import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import { automationIdle, drainAutomation } from "../src/automation.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// N17 (live, 2026-12-06): our own Day 0 message came back through WhatsApp Web flagged
// fromMe:false, was stored as the customer's reply, stopped every drip within seconds and the
// "replied → Interested / Hot" rule moved the lead.
describe("our own message echoed back is not a reply (N17)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-echo-123456";
  const DAY0 = "Namaste Sarthak ji, FLOVAX Day 0 offer";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_e', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = 'dev_e', lease_until = ?, grace_until = NULL WHERE id = 1").run(now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  async function setup(phone: string) {
    const seqId = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "FLOVAX" } })).json().id;
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps: [{ delaySeconds: 0, body: DAY0 }, { delaySeconds: 86400, body: "Day 1 follow up" }] } });
    const rule = await app.inject({ method: "POST", url: "/api/v1/automation-rules", headers, payload: { name: "Replied → Hot", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" }, runLimit: "every_time" } });
    expect(rule.statusCode, rule.body).toBe(201);
    const leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Sarthak", phoneE164: `+${phone}`, stageId: "stg_new" } })).json().id;
    const enr = await app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": "k" + phone }, payload: { leadId } });
    expect(enr.statusCode, enr.body).toBe(201);
    const claim = await claimNext(db, "dev_e", Date.now());
    expect(claim.item).toBeTruthy();
    return { seqId, leadId, enrollmentId: enr.json().id as string, claim: claim.item! };
  }

  function ack(phone: string, claim: { outboundId: string; claimToken: string }, waMessageId: string) {
    return app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${claim.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: claim.claimToken, toJid: `${phone}@c.us`, waMessageId },
    });
  }

  function inbound(phone: string, body: string, waMessageId: string, extra: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId, chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null,
        senderPhoneUser: phone, fromMe: false, body, waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct",
        fromJid: `${phone}@c.us`, toJid: "operator@c.us", ...extra,
      },
    });
  }

  async function state(leadId: string, enrollmentId: string) {
    await automationIdle(db);
    await drainAutomation(db);
    const enr = await db.prepare("SELECT status, stop_reason, replied_at FROM sequence_enrollment WHERE id = ?").get(enrollmentId) as any;
    const lead = await db.prepare("SELECT stage_id, last_inbound_at FROM lead WHERE id = ?").get(leadId) as any;
    const logs = await db.prepare("SELECT direction, from_me, outbound_id, body FROM message_log WHERE lead_id = ? ORDER BY created_at, id").all(leadId) as any[];
    const queued = await db.prepare("SELECT COUNT(*) AS n FROM outbound_queue WHERE lead_id = ? AND status = 'queued'").get(leadId) as { n: number };
    return { enr, lead, logs, queued: queued.n };
  }

  it("echo with the ack's own id (true_…) but fromMe:false is not a reply", async () => {
    const phone = "919800000101";
    const { leadId, enrollmentId, claim } = await setup(phone);
    const waId = `true_${phone}@c.us_3EB0AAAA1111BBBB`;
    expect((await ack(phone, claim, waId)).statusCode).toBe(200);
    const res = await inbound(phone, DAY0, waId);
    expect(res.statusCode).toBe(200);
    const st = await state(leadId, enrollmentId);
    expect(st.enr.status).toBe("active");
    expect(st.lead.stage_id).toBe("stg_new");
    expect(st.lead.last_inbound_at).toBeNull();
    expect(st.logs.filter((l) => l.direction === "inbound")).toHaveLength(0);
    expect(st.logs).toHaveLength(1);
    expect(st.queued).toBe(1); // Day 1 still queued
  });

  it("echo that arrives BEFORE the send ack (false_ id, same text) is logged once as outbound", async () => {
    const phone = "919800000102";
    const { leadId, enrollmentId, claim } = await setup(phone);
    const echo = await inbound(phone, `  ${DAY0}\n`, `false_${phone}@c.us_ECHOKEY0001`);
    expect(echo.statusCode).toBe(200);
    expect(echo.json()).toMatchObject({ echo: true, reason: "outbound_echo", outboundId: claim.outboundId });
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0CCCC2222`)).statusCode).toBe(200);
    const st = await state(leadId, enrollmentId);
    expect(st.enr.status).toBe("active");
    expect(st.lead.stage_id).toBe("stg_new");
    expect(st.logs).toEqual([{ direction: "outbound", from_me: 1, outbound_id: claim.outboundId, body: DAY0 }]);
    expect(st.queued).toBe(1);
  });

  it("echo under the other prefix (false_ vs true_, same message key) matches by id", async () => {
    const phone = "919800000103";
    const { leadId, enrollmentId, claim } = await setup(phone);
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0KEY99887766`)).statusCode).toBe(200);
    // WhatsApp shows a slightly different text (e.g. link preview), but it is the same message id.
    const res = await inbound(phone, DAY0 + " https://flovax.in", `false_${phone}@c.us_3EB0KEY99887766`);
    expect(res.json()).toMatchObject({ echo: true, duplicate: true });
    const st = await state(leadId, enrollmentId);
    expect(st.enr.status).toBe("active");
    expect(st.logs).toHaveLength(1);
  });

  it("a real customer reply still stops the drip and fires 'replied' rules", async () => {
    const phone = "919800000104";
    const { leadId, enrollmentId, claim } = await setup(phone);
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0REAL0001`)).statusCode).toBe(200);
    expect((await inbound(phone, DAY0, `true_${phone}@c.us_3EB0REAL0001`)).statusCode).toBe(200); // echo first
    expect((await inbound(phone, "Price kya hai?", `false_${phone}@c.us_CUSTOMER0001`)).json()).toMatchObject({ stored: true, duplicate: false });
    const st = await state(leadId, enrollmentId);
    expect(st.enr).toMatchObject({ status: "stopped", stop_reason: "replied" });
    expect(st.lead.stage_id).toBe("stg_contacted");
    expect(st.logs.map((l) => l.direction)).toEqual(["outbound", "inbound"]);
  });

  it("our message typed on the phone (fromMe, not a queue row) is logged as outbound and stops nothing", async () => {
    const phone = "919800000105";
    const { leadId, enrollmentId, claim } = await setup(phone);
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0TYPED001`)).statusCode).toBe(200);
    const res = await inbound(phone, "Sir call kar raha hoon", `true_${phone}@c.us_PHONE0001`, {
      fromMe: true, fromJid: "operator@c.us", toJid: `${phone}@c.us`,
    });
    expect(res.json()).toMatchObject({ stored: true });
    const st = await state(leadId, enrollmentId);
    expect(st.enr.status).toBe("active");
    expect(st.logs.map((l) => `${l.direction}:${l.from_me}`)).toEqual(["outbound:1", "outbound:1"]);
  });

  it("the same reply delivered twice at once is stored once and stops the drip once", async () => {
    const phone = "919800000106";
    const { leadId, enrollmentId, claim } = await setup(phone);
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0DUP00001`)).statusCode).toBe(200);
    const id = `false_${phone}@c.us_DUPLICATE01`;
    const [a, b] = await Promise.all([inbound(phone, "Haan batao", id), inbound(phone, "Haan batao", id)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect([a.json().duplicate, b.json().duplicate].sort()).toEqual([false, true]);
    const st = await state(leadId, enrollmentId);
    expect(st.logs.filter((l) => l.direction === "inbound")).toHaveLength(1);
    expect(st.enr.status).toBe("stopped");
    const runs = await db.prepare("SELECT COUNT(*) AS n FROM automation_event WHERE lead_id = ? AND type = 'lead_replied'").get(leadId) as { n: number };
    expect(runs.n).toBe(1);
  });

  it("if storing the message fails, the drip stop is rolled back too (atomic)", async () => {
    const phone = "919800000107";
    const { leadId, enrollmentId, claim } = await setup(phone);
    expect((await ack(phone, claim, `true_${phone}@c.us_3EB0ATOM0001`)).statusCode).toBe(200);
    // Something late in the same unit of work blows up (here: the lead_replied event insert).
    await db.execScript(`CREATE TRIGGER boom BEFORE INSERT ON automation_event WHEN NEW.type = 'lead_replied'
      BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const res = await inbound(phone, "Interested", `false_${phone}@c.us_ATOMIC0001`);
    expect(res.statusCode).toBe(500); // the extension retries 5xx
    const st = await state(leadId, enrollmentId);
    expect(st.enr.status).toBe("active");
    expect(st.logs.filter((l) => l.direction === "inbound")).toHaveLength(0);
    await db.execScript("DROP TRIGGER boom;");
    const retry = await inbound(phone, "Interested", `false_${phone}@c.us_ATOMIC0001`);
    expect(retry.json()).toMatchObject({ stored: true, duplicate: false });
    expect((await state(leadId, enrollmentId)).enr.status).toBe("stopped");
  });
});
