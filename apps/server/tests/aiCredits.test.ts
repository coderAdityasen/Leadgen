import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/app.js";
import { sha256 } from "../src/auth.js";
import { encryptApiKey, setAiClientFactory } from "../src/ai.js";
import { generateUlid } from "@leaddesk/shared";
import { setupAdmin } from "./helpers.js";

describe("AI credits (platform AI key, monthly allowance) and resend-all", () => {
  let db: Awaited<ReturnType<typeof openDb>>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let web: Record<string, string>;
  const deviceToken = "dev-ai-credits-secret-123";
  const deviceId = "dev_01J00000000000000000000009";
  let leadId: string;
  let modelCalls = 0;

  beforeEach(async () => {
    process.env["LEAD_DESK_BOOTSTRAP_SECRET"] = "secret-123456789";
    db = await openDb({ path: ":memory:" });
    await db
      .prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1")
      .run();
    app = await buildApp({ db, logLevel: "silent" });
    const setup = await setupAdmin(app, {
      bootstrapSecret: "secret-123456789",
      password: "supersecretpassword123",
      displayName: "Ada",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    web = { cookie: `leaddesk_session=${setup.cookies[0]!.value}`, "x-leaddesk-client": "web" };

    const now = Date.now();
    await db
      .prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at) VALUES (?, 'Chrome', ?, ?, ?)")
      .run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 60_000);
    leadId = generateUlid("led");
    await db
      .prepare("INSERT INTO lead (id, display_name, stage_id, ai_enabled, require_approval, created_at, updated_at) VALUES (?, 'Riya', 'stg_new', 1, 0, ?, ?)")
      .run(leadId, now, now);
    await db
      .prepare("INSERT INTO phone_identity (id, lead_id, e164, wa_jid, is_primary, created_at) VALUES (?, ?, '+919800000001', '919800000001@c.us', 1, ?)")
      .run(generateUlid("phn"), leadId, now);

    expect((await app.inject({ method: "PUT", url: "/api/v1/ai-settings", headers: web, payload: { mode: "auto" } })).statusCode).toBe(200);

    // This desk is billed like a client: a plan with ONE AI reply a month, on the platform key.
    const control = (app as unknown as { control: typeof db }).control;
    await control
      .prepare(
        `INSERT INTO plan (id, name, description, price_paise, currency, features_json, ai_credits, period_days, active, position, created_at, updated_at)
         VALUES ('pln_one', 'One', '', 10000, 'INR', '[]', 1, 30, 1, 0, ?, ?)`
      )
      .run(now, now);
    await control
      .prepare("UPDATE account SET billing_exempt = 0, plan_id = 'pln_one', paid_until = ? WHERE id = 'acc_default'")
      .run(now + 10 * 86_400_000);
    const key = encryptApiKey("xai-platform-key");
    await control
      .prepare("INSERT OR REPLACE INTO ai_provider (id, provider_base_url, model, api_key_ciphertext, api_key_nonce, api_key_last4, max_completion_tokens, updated_at) VALUES (1, 'https://api.x.ai/v1', 'grok-4.7', ?, ?, ?, 400, ?)")
      .run(key.ciphertext, key.nonce, key.last4, now);

    modelCalls = 0;
    setAiClientFactory(() => ({
      responses: {
        create: async () => {
          modelCalls++;
          return { output_text: "Thanks! We are open till 7pm.", usage: { reasoning_tokens: 10 } };
        },
      },
    }));
  });

  afterEach(async () => {
    setAiClientFactory(null);
    await app.close();
  });

  const inbound = (id: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: id,
        chatJid: "919800000001@c.us",
        fromJid: "919800000001@c.us",
        toJid: "919800000099@c.us",
        fromMe: false,
        body: "When are you open?",
        waTimestamp: new Date().toISOString(),
        chatKind: "direct",
      },
    });

  it("uses one credit per AI reply and stops drafting when the month's credits are used up", async () => {
    const first = (await inbound("msg_credit_1")).json();
    expect(first.aiState).toBe("drafted");
    const second = (await inbound("msg_credit_2")).json();
    expect(second).toMatchObject({ aiState: "skipped", aiReason: "ai_credits_exhausted" });
    expect(modelCalls).toBe(1);

    const ai = (await app.inject({ method: "GET", url: "/api/v1/ai-settings", headers: web })).json();
    expect(ai.credits).toMatchObject({ limit: 1, used: 1, remaining: 0, unlimited: false });
    const report = (await app.inject({ method: "GET", url: "/api/v1/reports/overview?days=7", headers: web })).json();
    expect(report.ai).toMatchObject({ mode: "auto", replies: 1, credits: { used: 1, limit: 1 } });
    expect(report.ai.daily).toHaveLength(7);
    expect(report.ai.daily.at(-1).replies).toBe(1);
  });

  it("approves every message waiting for approval in one go, leaving do-not-message leads alone", async () => {
    const now = Date.now();
    const blocked = generateUlid("led");
    await db
      .prepare("INSERT INTO lead (id, display_name, stage_id, do_not_message, created_at, updated_at) VALUES (?, 'Stop', 'stg_new', 1, ?, ?)")
      .run(blocked, now, now);
    const insert = (lead: string, status: string) =>
      db
        .prepare(
          `INSERT INTO outbound_queue (id, lead_id, kind, body, status, due_at, earliest_due_at, created_at)
           VALUES (?, ?, 'manual', 'Hello', ?, ?, ?, ?)`
        )
        .run(generateUlid("out"), lead, status, now + 3_600_000, now + 3_600_000, now);
    await insert(leadId, "needs_approval");
    await insert(leadId, "needs_approval");
    await insert(blocked, "needs_approval");
    await insert(leadId, "failed");

    const counts = (await app.inject({ method: "GET", url: "/api/v1/outbound/counts", headers: web })).json().counts;
    expect(counts).toMatchObject({ needs_approval: 3, failed: 1 });

    const res = await app.inject({ method: "POST", url: "/api/v1/outbound/resend-all", headers: web, payload: { status: "needs_approval" } });
    expect(res.json()).toEqual({ requeued: 2, skipped: 1 });
    const after = (await app.inject({ method: "GET", url: "/api/v1/outbound/counts", headers: web })).json().counts;
    expect(after).toMatchObject({ needs_approval: 1, queued: 2, failed: 1 });

    expect((await app.inject({ method: "POST", url: "/api/v1/outbound/resend-all", headers: web, payload: { status: "failed" } })).json()).toEqual({
      requeued: 1,
      skipped: 0,
    });
    expect((await app.inject({ method: "POST", url: "/api/v1/outbound/resend-all", headers: web, payload: { status: "sent" } })).statusCode).toBe(400);
  });
});
