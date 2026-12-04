import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import { automationIdle, drainAutomation } from "../src/automation.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// N15: a customer's STOP fired "replied" rules, so an opted-out lead was moved to
// "Interested / Hot" (the FLOVAX setup) for a salesperson to call.
describe("STOP is not a reply (N15)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-stop-123456";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_s', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = 'dev_s', lease_until = ?, grace_until = NULL WHERE id = 1").run(now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  async function leadThatGotAMessage(phone: string, seqId: string): Promise<string> {
    const id = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Dealer " + phone.slice(-2), phoneE164: `+${phone}`, stageId: "stg_new" } })).json().id;
    expect((await app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": "k" + phone }, payload: { leadId: id } })).statusCode).toBe(201);
    const c = await claimNext(db, "dev_s", Date.now());
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${c.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: c.item!.claimToken, toJid: `${phone}@c.us`, waMessageId: `true_${phone}@c.us_A${phone}` },
    });
    expect(ack.statusCode).toBe(200);
    return id;
  }

  function inbound(phone: string, body: string) {
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: `false_${phone}@c.us_${Math.random().toString(36).slice(2)}`, chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null,
        senderPhoneUser: phone, fromMe: false, body, waTimestamp: new Date(Date.now() + 2000).toISOString(), chatKind: "direct",
        fromJid: `${phone}@c.us`, toJid: "operator@c.us",
      },
    });
  }

  it("STOP opts out without moving the lead; a real reply still moves it", async () => {
    const seqId = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "Drip" } })).json().id;
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps: [{ delaySeconds: 0, body: "Hi" }, { delaySeconds: 86400, body: "Again" }] } });
    const rule = await app.inject({ method: "POST", url: "/api/v1/automation-rules", headers, payload: { name: "Replied → Hot", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" }, runLimit: "every_time" } });
    expect(rule.statusCode, rule.body).toBe(201);

    const stopper = await leadThatGotAMessage("919800000011", seqId);
    const keen = await leadThatGotAMessage("919800000012", seqId);
    expect((await inbound("919800000011", "STOP")).statusCode).toBeLessThan(300);
    expect((await inbound("919800000012", "Catalog bhejo")).statusCode).toBeLessThan(300);
    await automationIdle(db);
    await drainAutomation(db);

    const row = async (id: string) => (await db.prepare("SELECT stage_id, do_not_message FROM lead WHERE id = ?").get(id)) as { stage_id: string; do_not_message: number };
    expect(await row(stopper)).toEqual({ stage_id: "stg_new", do_not_message: 1 });
    expect(await row(keen)).toEqual({ stage_id: "stg_contacted", do_not_message: 0 });
  });
});
