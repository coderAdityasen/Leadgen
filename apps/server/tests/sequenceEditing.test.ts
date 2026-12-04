import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import { renderTemplate, unfilledPlaceholders } from "../src/template.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

describe("greeting when the lead has no real name (N13)", () => {
  const noName = { display_name: "+919800000001", name_is_placeholder: 1 };
  const named = { display_name: "Ravi Kumar", name_is_placeholder: 0 };
  it("keeps the honorific instead of 'there ji'", () => {
    expect(renderTemplate("Namaste {{first_name}} ji 🙏", noName)).toBe("Namaste ji 🙏");
    expect(renderTemplate("{{first_name}} ji, ek zaroori update", noName)).toBe("Ji, ek zaroori update");
    expect(renderTemplate("Hello\n{{display_name}} sir, catalog", noName)).toBe("Hello\nSir, catalog");
    expect(renderTemplate("Namaste {{first_name}} ji", noName, "Sir")).toBe("Namaste ji");
  });
  it("is unchanged for named leads and without an honorific", () => {
    expect(renderTemplate("Namaste {{first_name}} ji 🙏", named)).toBe("Namaste Ravi ji 🙏");
    expect(renderTemplate("Hi {{first_name}},", noName)).toBe("Hi there,");
    expect(renderTemplate("{{first_name}} jiska order", noName)).toBe("there jiska order");
  });
});

describe("unfilled [placeholders] (N14)", () => {
  it("finds square-bracket fill-ins once each", () => {
    expect(unfilledPlaceholders("₹[buy_price] / ₹[sell_price], [buy_price]")).toEqual(["[buy_price]", "[sell_price]"]);
    expect(unfilledPlaceholders("No fill-ins here 🙂")).toEqual([]);
  });
});

describe("editing a sequence that leads are in (N12) + placeholder warnings (N14)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let leadId: string;
  const deviceToken = "dev-token-seqedit-123456";
  const deviceId = "dev_01J0000000000000000SEQED1";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Ravi Kumar", phoneE164: "+919811100001", stageId } })).json().id;
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)").run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  async function seqWith(steps: { delaySeconds: number; body: string }[]) {
    const id = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "FLOVAX" } })).json().id;
    const put = await app.inject({ method: "PUT", url: `/api/v1/sequences/${id}/steps`, headers, payload: { steps } });
    return { id, put };
  }

  it("warns about [fill-ins] on save and on read", async () => {
    const { id, put } = await seqWith([
      { delaySeconds: 0, body: "Namaste {{first_name}} ji" },
      { delaySeconds: 60, body: "Buying ₹[buy_price], selling ₹[sell_price]" },
    ]);
    expect(put.statusCode).toBe(200);
    expect(put.json().steps[1].placeholders).toEqual(["[buy_price]", "[sell_price]"]);
    expect(put.json().warnings).toHaveLength(1);
    expect(put.json().warnings[0]).toMatch(/Step 2 still has \[buy_price\], \[sell_price\]/);
    const get = (await app.inject({ method: "GET", url: `/api/v1/sequences/${id}`, headers })).json();
    expect(get.warnings).toHaveLength(1);
    expect(get.steps[0].placeholders).toEqual([]);
  });

  it("an enabled rule that starts a sequence with [fill-ins] gets a warning", async () => {
    const { id } = await seqWith([{ delaySeconds: 0, body: "Scheme valid till [date]" }]);
    const on = await app.inject({ method: "POST", url: "/api/v1/automation-rules", headers, payload: { name: "New → FLOVAX", trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: id } } } });
    expect(on.statusCode, on.body).toBe(201);
    expect(on.json().warnings.join(" ")).toMatch(/\[fill-in\] text in step 1/);
    const off = await app.inject({ method: "POST", url: "/api/v1/automation-rules", headers, payload: { name: "Off", enabled: false, trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: id } } } });
    expect(off.statusCode, off.body).toBe(201);
    expect(off.json().warnings.join(" ")).not.toMatch(/fill-in/);
  });

  it("edits text in place, adds steps, re-renders the queued message, refuses removing a reached step", async () => {
    const { id } = await seqWith([
      { delaySeconds: 0, body: "Hi {{first_name}}" },
      { delaySeconds: 60, body: "Price ₹[buy_price]" },
      { delaySeconds: 60, body: "Last one" },
    ]);
    const enr = await app.inject({ method: "POST", url: `/api/v1/sequences/${id}/enrollments`, headers: { ...headers, "Idempotency-Key": "k1" }, payload: { leadId } });
    expect(enr.statusCode).toBe(201);
    // Send step 1 so step 2 is queued.
    const c = await claimNext(db, deviceId, Date.now());
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${c.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: c.item!.claimToken, toJid: "919811100001@c.us", waMessageId: "true_919811100001@c.us_X1" },
    });
    expect(ack.statusCode).toBe(200);
    const before = (await app.inject({ method: "GET", url: `/api/v1/sequences/${id}`, headers })).json();

    // Fill the placeholder in step 2 and add a 4th step, while the lead is waiting on step 2.
    const put = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${id}/steps`,
      headers,
      payload: {
        steps: [
          { delaySeconds: 0, body: "Hi {{first_name}}" },
          { delaySeconds: 120, body: "Price ₹450 for {{first_name}}" },
          { delaySeconds: 60, body: "Last one" },
          { delaySeconds: 60, body: "Bonus" },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ inUse: true, updatedQueuedMessages: 1, warnings: [] });
    expect(put.json().steps.slice(0, 3).map((s: any) => s.id)).toEqual(before.steps.map((s: any) => s.id));
    expect(put.json().steps).toHaveLength(4);
    const queued = (await db.prepare("SELECT body FROM outbound_queue WHERE status = 'queued' AND lead_id = ?").all(leadId)) as { body: string }[];
    expect(queued.map((q) => q.body)).toEqual(["Price ₹450 for Ravi"]);

    // Step 2 has been reached: it cannot be removed.
    const remove = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${id}/steps`,
      headers,
      payload: { steps: [{ delaySeconds: 0, body: "Hi {{first_name}}" }] },
    });
    expect(remove.statusCode).toBe(409);
    expect(remove.json().error.code).toBe("steps_in_use");
    expect(remove.json().error.message).toMatch(/step 2/);
    // Removing only the not-yet-reached steps 3 and 4 is fine.
    const trim = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${id}/steps`,
      headers,
      payload: { steps: [{ delaySeconds: 0, body: "Hi {{first_name}}" }, { delaySeconds: 120, body: "Price ₹450 for {{first_name}}" }] },
    });
    expect(trim.statusCode).toBe(200);
    expect(trim.json().steps).toHaveLength(2);
  });
});
