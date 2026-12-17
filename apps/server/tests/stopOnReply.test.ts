import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { automationIdle } from "../src/automation.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

describe("manual outgoing WhatsApp messages and per-sequence stop-on-reply", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-stopreply-123";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: "leaddesk_session=" + login.cookies[0]!.value, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_s', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/v1/extension/inbound", headers: { authorization: "Bearer " + deviceToken }, payload });

  /** A message our account typed to a number (fromMe), as the extension forwards it. */
  function outgoing(phone: string, body: string, waMessageId: string, extra: Record<string, unknown> = {}) {
    return post({
      waMessageId, chatJid: phone + "@c.us", senderJid: null, senderLid: null, senderPhoneUser: null,
      fromMe: true, body, waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct",
      fromJid: "operator@c.us", toJid: phone + "@c.us", ...extra,
    });
  }
  function customer(phone: string, body: string, waMessageId: string) {
    return post({
      waMessageId, chatJid: phone + "@c.us", senderJid: phone + "@c.us", senderLid: null, senderPhoneUser: phone,
      fromMe: false, body, waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct",
      fromJid: phone + "@c.us", toJid: "operator@c.us",
    });
  }
  const leadCount = async () => ((await db.prepare("SELECT COUNT(*) AS n FROM lead").get()) as { n: number }).n;
  const logCount = async () => ((await db.prepare("SELECT COUNT(*) AS n FROM message_log").get()) as { n: number }).n;

  async function makeSequence(name: string, stopOnReply?: boolean | null) {
    const payload: Record<string, unknown> = { name };
    if (stopOnReply !== undefined) payload.stopOnReply = stopOnReply;
    const res = await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().id as string;
    const st = await app.inject({ method: "PUT", url: "/api/v1/sequences/" + id + "/steps", headers, payload: { steps: [{ delaySeconds: 3600, body: name + " step 1" }, { delaySeconds: 7200, body: name + " step 2" }] } });
    expect(st.statusCode, st.body).toBe(200);
    return id;
  }
  async function makeLead(phone: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Lead " + phone, phoneE164: "+" + phone, stageId: "stg_new" } });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }
  async function enroll(seqId: string, leadId: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/sequences/" + seqId + "/enrollments", headers: { ...headers, "Idempotency-Key": "k-" + seqId + "-" + leadId }, payload: { leadId } });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }
  const enrollment = async (id: string) =>
    (await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE id = ?").get(id)) as { status: string; stop_reason: string | null };
  const queueOf = async (enrollmentId: string) =>
    ((await db.prepare("SELECT status FROM outbound_queue WHERE enrollment_id = ?").all(enrollmentId)) as { status: string }[]).map((r) => r.status);
  const setGlobal = (on: boolean) => db.prepare("UPDATE desk_policy SET stop_sequence_on_reply = ? WHERE id = 1").run(on ? 1 : 0);

  describe("manual outgoing messages to unknown numbers", () => {
    it("fromMe:true to an unknown number creates no lead and stores nothing", async () => {
      const res = await outgoing("919811100001", "Hi, is this Rahul?", "true_919811100001@c.us_MANUAL0001");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ stored: false, reason: "outbound_unknown_contact" });
      expect(await leadCount()).toBe(0);
      expect(await logCount()).toBe(0);
      expect(((await db.prepare("SELECT COUNT(*) AS n FROM phone_identity").get()) as { n: number }).n).toBe(0);
    });

    it("a true_ WhatsApp id with fromMe:false to an unknown number is treated as ours too", async () => {
      const res = await outgoing("919811100002", "Hello", "true_919811100002@c.us_MANUAL0002", { fromMe: false });
      expect(res.json()).toEqual({ stored: false, reason: "outbound_unknown_contact" });
      expect(await leadCount()).toBe(0);
    });

    it("an unknown @lid recipient we messaged creates no lead", async () => {
      const res = await post({
        waMessageId: "true_555000111222@lid_MANUAL0003", chatJid: "555000111222@lid", fromMe: true, body: "Hi",
        waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct", fromJid: "operator@c.us", toJid: "555000111222@lid",
      });
      expect(res.json()).toEqual({ stored: false, reason: "outbound_unknown_contact" });
      expect(await leadCount()).toBe(0);
    });

    it("fromMe:true to an existing lead logs the outbound message and stops nothing", async () => {
      const phone = "919811100003";
      const leadId = await makeLead(phone);
      const seqId = await makeSequence("Drip");
      const enrId = await enroll(seqId, leadId);
      const before = await queueOf(enrId);
      const res = await outgoing(phone, "Kal call karta hoon", "true_" + phone + "@c.us_MANUAL0004");
      expect(res.json()).toMatchObject({ stored: true, duplicate: false, leadId });
      const logs = (await db.prepare("SELECT direction, from_me FROM message_log WHERE lead_id = ?").all(leadId)) as { direction: string; from_me: number }[];
      expect(logs).toEqual([{ direction: "outbound", from_me: 1 }]);
      expect((await enrollment(enrId)).status).toBe("active");
      expect(await queueOf(enrId)).toEqual(before);
      expect(await leadCount()).toBe(1);
    });

    it("a customer message from an unknown number still creates a new lead", async () => {
      const res = await customer("919811100004", "Price?", "false_919811100004@c.us_CUST0001");
      expect(res.json()).toMatchObject({ stored: true, duplicate: false });
      expect(await leadCount()).toBe(1);
      // after our ignored manual message, the person's own reply creates the lead
      await outgoing("919811100005", "Hi", "true_919811100005@c.us_MANUAL0005");
      expect(await leadCount()).toBe(1);
      await customer("919811100005", "Yes?", "false_919811100005@c.us_CUST0002");
      expect(await leadCount()).toBe(2);
    });
  });

  describe("sequence API stopOnReply", () => {
    it("defaults to null (inherit), accepts true/false/null, rejects other values", async () => {
      const id = await makeSequence("A");
      let got = (await app.inject({ method: "GET", url: "/api/v1/sequences/" + id, headers })).json();
      expect(got).toMatchObject({ stopOnReply: null, effectiveStopOnReply: true, deskStopOnReply: true });
      for (const v of [false, true, null]) {
        const r = await app.inject({ method: "PATCH", url: "/api/v1/sequences/" + id, headers, payload: { stopOnReply: v } });
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json().stopOnReply).toBe(v);
      }
      for (const bad of ["yes", 1, 0, {}]) {
        const r = await app.inject({ method: "PATCH", url: "/api/v1/sequences/" + id, headers, payload: { stopOnReply: bad } });
        expect(r.statusCode).toBe(400);
        const c = await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "bad", stopOnReply: bad } });
        expect(c.statusCode).toBe(400);
      }
      const created = await makeSequence("B", false);
      const list = (await app.inject({ method: "GET", url: "/api/v1/sequences", headers })).json().items as any[];
      expect(list.find((s) => s.id === created)).toMatchObject({ stopOnReply: false, effectiveStopOnReply: false });
      // PATCH of other fields leaves the setting alone
      await app.inject({ method: "PATCH", url: "/api/v1/sequences/" + created, headers, payload: { name: "B2" } });
      got = (await app.inject({ method: "GET", url: "/api/v1/sequences/" + created, headers })).json();
      expect(got.stopOnReply).toBe(false);
      await setGlobal(false);
      got = (await app.inject({ method: "GET", url: "/api/v1/sequences/" + id, headers })).json();
      expect(got).toMatchObject({ stopOnReply: null, effectiveStopOnReply: false, deskStopOnReply: false });
    });
  });

  describe("per-sequence stop on reply", () => {
    it("stopOnReply:false keeps the enrollment active and its queued messages when the lead replies, global ON", async () => {
      await setGlobal(true);
      const phone = "919822200001";
      const leadId = await makeLead(phone);
      const enrId = await enroll(await makeSequence("Keep", false), leadId);
      const before = await queueOf(enrId);
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((s) => s === "queued" || s === "needs_approval")).toBe(true);
      expect((await customer(phone, "Interested", "false_" + phone + "@c.us_R1")).json()).toMatchObject({ stored: true });
      await automationIdle(db);
      expect(await enrollment(enrId)).toMatchObject({ status: "active", stop_reason: null });
      expect(await queueOf(enrId)).toEqual(before);
    });

    it("stopOnReply:true stops the enrollment and cancels its queued messages, global OFF", async () => {
      await setGlobal(false);
      const phone = "919822200002";
      const leadId = await makeLead(phone);
      const enrId = await enroll(await makeSequence("Stop", true), leadId);
      await customer(phone, "Interested", "false_" + phone + "@c.us_R2");
      expect(await enrollment(enrId)).toMatchObject({ status: "stopped", stop_reason: "replied" });
      const q = await queueOf(enrId);
      expect(q.length).toBeGreaterThan(0);
      expect(q.every((s) => s === "cancelled")).toBe(true);
    });

    it("stopOnReply NULL inherits the global setting", async () => {
      const p1 = "919822200003";
      const l1 = await makeLead(p1);
      const e1 = await enroll(await makeSequence("Inherit on"), l1);
      await setGlobal(true);
      await customer(p1, "ok", "false_" + p1 + "@c.us_R3");
      expect(await enrollment(e1)).toMatchObject({ status: "stopped", stop_reason: "replied" });

      const p2 = "919822200004";
      const l2 = await makeLead(p2);
      const e2 = await enroll(await makeSequence("Inherit off"), l2);
      const before = await queueOf(e2);
      await setGlobal(false);
      await customer(p2, "ok", "false_" + p2 + "@c.us_R4");
      expect((await enrollment(e2)).status).toBe("active");
      expect(await queueOf(e2)).toEqual(before);
    });

    it("a lead has only one active enrollment; a kept one stays active on reply", async () => {
      // The schema allows one active enrollment per lead (idx_sequence_enrollment_lead_active).
      await setGlobal(true);
      const phone = "919822200005";
      const leadId = await makeLead(phone);
      const keep = await enroll(await makeSequence("Keep", false), leadId);
      const other = await makeSequence("Stop", true);
      const res = await app.inject({ method: "POST", url: "/api/v1/sequences/" + other + "/enrollments", headers: { ...headers, "Idempotency-Key": "k-mixed" }, payload: { leadId } });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      await customer(phone, "hello", "false_" + phone + "@c.us_R5");
      expect((await enrollment(keep)).status).toBe("active");
    });

    it("with two active enrollments (constraint lifted), a reply stops only the stop-on-reply one and cancels only its queue", async () => {
      await setGlobal(true);
      const phone = "919822200006";
      const leadId = await makeLead(phone);
      const keep = await enroll(await makeSequence("Keep", false), leadId);
      const stopSeq = await makeSequence("Stop", true);
      await db.execScript("DROP INDEX idx_sequence_enrollment_lead_active;");
      const now = Date.now() - 5000;
      const stop = "enr_mixed_stop";
      await db.prepare("INSERT INTO sequence_enrollment (id, sequence_id, lead_id, status, started_at) VALUES (?, ?, ?, 'active', ?)").run(stop, stopSeq, leadId, now);
      await db.prepare("INSERT INTO outbound_queue (id, lead_id, kind, body, status, earliest_due_at, due_at, enrollment_id, created_at) VALUES ('out_mixed', ?, 'sequence', 'x', 'queued', ?, ?, ?, ?)").run(leadId, now, now, stop, now);
      const keepBefore = await queueOf(keep);
      expect(keepBefore.length).toBeGreaterThan(0);
      await customer(phone, "hello", "false_" + phone + "@c.us_R6");
      expect((await enrollment(keep)).status).toBe("active");
      expect(await queueOf(keep)).toEqual(keepBefore);
      expect(await enrollment(stop)).toMatchObject({ status: "stopped", stop_reason: "replied" });
      expect(await queueOf(stop)).toEqual(["cancelled"]);
    });

    it("STOP stops every sequence, including stopOnReply:false", async () => {
      await setGlobal(false);
      const phone = "919822200007";
      const leadId = await makeLead(phone);
      const enrId = await enroll(await makeSequence("Keep", false), leadId);
      await customer(phone, "STOP", "false_" + phone + "@c.us_R7");
      expect(await enrollment(enrId)).toMatchObject({ status: "stopped", stop_reason: "opted_out" });
      expect((await queueOf(enrId)).every((s) => s === "cancelled")).toBe(true);
      expect(((await db.prepare("SELECT do_not_message FROM lead WHERE id = ?").get(leadId)) as any).do_not_message).toBe(1);
    });

    it("our own manual message to a lead in a stop-on-reply sequence does not stop it", async () => {
      const phone = "919822200008";
      const leadId = await makeLead(phone);
      const enrId = await enroll(await makeSequence("Stop", true), leadId);
      await outgoing(phone, "following up", "true_" + phone + "@c.us_M8");
      expect((await enrollment(enrId)).status).toBe("active");
    });
  });
});
