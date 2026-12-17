import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

describe("RF1: retrying a failed sequence step continues the sequence", () => {
  let app: FastifyInstance;
  let db: Db;
  let h: Record<string, string>;
  const devTok = "dev-token-retry-123456";
  const devId = "dev_retry_1";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const s = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    h = { cookie: `leaddesk_session=${s.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)").run(devId, sha256(devTok), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL").run(devId, now + 6 * 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  const due = () => db.prepare("UPDATE outbound_queue SET due_at = ?, earliest_due_at = ? WHERE status = 'queued'").run(Date.now() - 1000, Date.now() - 1000);
  async function makeLead(phone: string) {
    const r = await app.inject({ method: "POST", url: "/api/v1/leads", headers: h, payload: { displayName: "Patient " + phone, phoneE164: "+" + phone, stageId: "stg_new" } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  }
  async function makeSequence(name: string, steps = ["s1", "s2", "s3"], stopOnReply?: boolean) {
    const payload: Record<string, unknown> = { name };
    if (stopOnReply !== undefined) payload.stopOnReply = stopOnReply;
    const id = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers: h, payload })).json().id as string;
    const st = await app.inject({ method: "PUT", url: `/api/v1/sequences/${id}/steps`, headers: h, payload: { steps: steps.map((b) => ({ delaySeconds: 0, body: b })) } });
    expect(st.statusCode, st.body).toBe(200);
    return id;
  }
  async function enroll(seq: string, lead: string) {
    const r = await app.inject({ method: "POST", url: `/api/v1/sequences/${seq}/enrollments`, headers: { ...h, "Idempotency-Key": `k-${seq}-${lead}-${Math.random()}` }, payload: { leadId: lead } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  }
  async function claimDue() {
    await due();
    const c = await claimNext(db, devId, Date.now());
    return c.item ?? null;
  }
  const devHeaders = { authorization: `Bearer ${devTok}` };
  async function failPerm(item: { outboundId: string; claimToken: string }) {
    const r = await app.inject({ method: "POST", url: `/api/v1/extension/outbound/${item.outboundId}/fail`, headers: devHeaders, payload: { claimToken: item.claimToken, transient: false, errorClass: "open_failed", detail: "WhatsApp did not open the chat" } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe("failed");
  }
  let ackN = 0;
  async function ack(item: { outboundId: string; claimToken: string; toE164?: string | null }) {
    const r = await app.inject({ method: "POST", url: `/api/v1/extension/outbound/${item.outboundId}/ack`, headers: devHeaders, payload: { claimToken: item.claimToken, waMessageId: `true_ack_${++ackN}`, toJid: String(item.toE164).replace("+", "") + "@c.us" } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe("sent");
  }
  const retry = (id: string) => app.inject({ method: "POST", url: `/api/v1/outbound/${id}/retry`, headers: h });
  const enr = async (id: string) => (await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE id = ?").get(id)) as { status: string; stop_reason: string | null };
  const queuedBodies = async (enrollmentId: string) =>
    ((await db.prepare("SELECT body FROM outbound_queue WHERE enrollment_id = ? AND status = 'queued' ORDER BY body").all(enrollmentId)) as { body: string }[]).map((r) => r.body);
  function customer(phone: string, body: string, id: string) {
    return app.inject({ method: "POST", url: "/api/v1/extension/inbound", headers: devHeaders, payload: {
      waMessageId: id, chatJid: phone + "@c.us", senderJid: phone + "@c.us", senderLid: null, senderPhoneUser: phone,
      fromMe: false, body, waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct", fromJid: phone + "@c.us", toJid: "operator@c.us",
    } });
  }

  /** Lead in a 3-step sequence whose first step failed permanently. */
  async function failedFirstStep(phone: string, stopOnReply?: boolean) {
    const lead = await makeLead(phone);
    const seq = await makeSequence("Report follow-up " + phone, ["s1", "s2", "s3"], stopOnReply);
    const e = await enroll(seq, lead);
    const item = (await claimDue())!;
    expect(item.body).toBe("s1");
    await failPerm(item);
    expect(await enr(e)).toEqual({ status: "stopped", stop_reason: "step_failed" });
    return { lead, seq, e, failedId: item.outboundId };
  }

  it("retry reactivates the enrollment and the retried step's ack queues the next step", async () => {
    const { e, failedId } = await failedFirstStep("919800000001");
    const r = await retry(failedId);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe("queued");
    expect(r.json().sequenceResumed).toBe(true);
    expect(await enr(e)).toEqual({ status: "active", stop_reason: null });

    const again = (await claimDue())!;
    expect(again.outboundId).toBe(failedId);
    await ack(again);
    expect(await queuedBodies(e)).toEqual(["s2"]);
    expect((await enr(e)).status).toBe("active");

    // and the rest of the drip runs to the end
    const s2 = (await claimDue())!;
    expect(s2.body).toBe("s2");
    await ack(s2);
    const s3 = (await claimDue())!;
    expect(s3.body).toBe("s3");
    await ack(s3);
    expect((await enr(e)).status).toBe("completed");
  });

  it("a lead can be enrolled again after the retried sequence finishes (no stuck active enrollment)", async () => {
    const { lead, seq, e, failedId } = await failedFirstStep("919800000002");
    await retry(failedId);
    for (let i = 0; i < 3; i++) await ack((await claimDue())!);
    expect((await enr(e)).status).toBe("completed");
    await enroll(seq, lead);
  });

  it("does not resume when the lead replied after the failure and the sequence stops on reply", async () => {
    const { e, failedId } = await failedFirstStep("919800000003");
    const inb = await customer("919800000003", "Report kab milegi?", "in_rf1_3");
    expect(inb.statusCode).toBe(200);
    const r = await retry(failedId);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().sequenceResumed).toBe(false);
    expect((await enr(e)).status).toBe("stopped");
    await ack((await claimDue())!);
    expect(await queuedBodies(e)).toEqual([]);
  });

  it("resumes after a reply when the sequence is set to continue on reply", async () => {
    const { e, failedId } = await failedFirstStep("919800000004", false);
    await customer("919800000004", "ok thanks", "in_rf1_4");
    const r = await retry(failedId);
    expect(r.json().sequenceResumed).toBe(true);
    expect((await enr(e)).status).toBe("active");
    await ack((await claimDue())!);
    expect(await queuedBodies(e)).toEqual(["s2"]);
  });

  it("does not resume when the lead was put in another sequence after the failure", async () => {
    const { lead, e, failedId } = await failedFirstStep("919800000005");
    const other = await makeSequence("Other", ["o1"]);
    const e2 = await enroll(other, lead);
    const r = await retry(failedId);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().sequenceResumed).toBe(false);
    expect((await enr(e)).status).toBe("stopped");
    expect((await enr(e2)).status).toBe("active");
  });

  it("refuses to retry when the lead is archived or do-not-message", async () => {
    const a = await failedFirstStep("919800000006");
    await db.prepare("UPDATE lead SET archived_at = ? WHERE id = ?").run(Date.now(), a.lead);
    const ra = await retry(a.failedId);
    expect(ra.statusCode).toBe(409);
    expect(ra.json().error.code).toBe("lead_archived");

    const d = await failedFirstStep("919800000007");
    await db.prepare("UPDATE lead SET do_not_message = 1 WHERE id = ?").run(d.lead);
    const rd = await retry(d.failedId);
    expect(rd.statusCode).toBe(409);
    expect(rd.json().error.code).toBe("do_not_message");
    expect(((await db.prepare("SELECT status FROM outbound_queue WHERE id = ?").get(d.failedId)) as any).status).toBe("failed");
  });

  it("does not resend a step whose sequence was stopped by the lead's reply while the step was being sent", async () => {
    const lead = await makeLead("919800000008");
    const seq = await makeSequence("Reply during send", ["s1", "s2"]);
    const e = await enroll(seq, lead);
    const item = (await claimDue())!;
    await customer("919800000008", "Not interested", "in_rf1_8");
    expect((await enr(e)).stop_reason).toBe("replied");
    await failPerm(item);
    expect((await enr(e)).stop_reason).toBe("replied");
    const r = await retry(item.outboundId);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("sequence_ended");
  });

  it("a failed manual message retries as before", async () => {
    const lead = await makeLead("919800000009");
    const s = await app.inject({ method: "POST", url: `/api/v1/leads/${lead}/send`, headers: { ...h, "Idempotency-Key": "m1" }, payload: { body: "hello" } });
    expect(s.statusCode, s.body).toBeLessThan(300);
    const item = (await claimDue())!;
    await failPerm(item);
    const r = await retry(item.outboundId);
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe("queued");
    expect(r.json().sequenceResumed).toBeUndefined();
  });

  it("retrying a needs_review sequence step keeps the still-active enrollment running", async () => {
    const lead = await makeLead("919800000010");
    const seq = await makeSequence("Review", ["s1", "s2"]);
    const e = await enroll(seq, lead);
    const item = (await claimDue())!;
    const u = await app.inject({ method: "POST", url: `/api/v1/extension/outbound/${item.outboundId}/uncertain`, headers: devHeaders, payload: { claimToken: item.claimToken, detail: "?" } });
    expect(u.statusCode).toBe(200);
    const r = await retry(item.outboundId);
    expect(r.statusCode).toBe(200);
    expect(r.json().sequenceResumed).toBe(true);
    await ack((await claimDue())!);
    expect(await queuedBodies(e)).toEqual(["s2"]);
  });
});
