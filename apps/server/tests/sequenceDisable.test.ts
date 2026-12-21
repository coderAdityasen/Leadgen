import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

describe("DS1: disabling a sequence stops active enrollments and cancels waiting messages", () => {
  let app: FastifyInstance;
  let db: Db;
  let h: Record<string, string>;
  const devTok = "dev-token-ds1-123456";
  const devId = "dev_ds1_1";
  const devHeaders = { authorization: `Bearer ${devTok}` };

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const s = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Ada",
      timezone: "UTC",
      defaultCountry: "IN",
    });
    h = { cookie: `leaddesk_session=${s.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db
      .prepare(
        "INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)"
      )
      .run(devId, sha256(devTok), now, now);
    await db
      .prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL")
      .run(devId, now + 6 * 3600_000);
    await db
      .prepare(
        "UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1"
      )
      .run();
  });

  afterEach(async () => {
    await app.close();
  });

  const due = () =>
    db
      .prepare("UPDATE outbound_queue SET due_at = ?, earliest_due_at = ? WHERE status = 'queued'")
      .run(Date.now() - 1000, Date.now() - 1000);

  async function makeLead(phone: string) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/leads",
      headers: h,
      payload: { displayName: "Lead " + phone, phoneE164: "+" + phone, stageId: "stg_new" },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  }

  async function makeSequence(name: string, steps = ["s1", "s2", "s3"]) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sequences",
      headers: h,
      payload: { name },
    });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id as string;
    const st = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${id}/steps`,
      headers: h,
      payload: { steps: steps.map((b) => ({ delaySeconds: 0, body: b })) },
    });
    expect(st.statusCode, st.body).toBe(200);
    return id;
  }

  async function enroll(seq: string, lead: string) {
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sequences/${seq}/enrollments`,
      headers: { ...h, "Idempotency-Key": `k-${seq}-${lead}-${Math.random()}` },
      payload: { leadId: lead },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  }

  async function claimDue() {
    await due();
    const c = await claimNext(db, devId, Date.now());
    return c.item ?? null;
  }

  let ackN = 0;
  async function ack(item: { outboundId: string; claimToken: string; toE164?: string | null }) {
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${item.outboundId}/ack`,
      headers: devHeaders,
      payload: {
        claimToken: item.claimToken,
        waMessageId: `true_ds1_${++ackN}`,
        toJid: String(item.toE164).replace("+", "") + "@c.us",
      },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe("sent");
  }

  async function failPerm(item: { outboundId: string; claimToken: string }) {
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${item.outboundId}/fail`,
      headers: devHeaders,
      payload: {
        claimToken: item.claimToken,
        transient: false,
        errorClass: "open_failed",
        detail: "not on WhatsApp",
      },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe("failed");
  }

  const patchSeq = (seqId: string, payload: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: `/api/v1/sequences/${seqId}`, headers: h, payload });

  const getEnr = async (id: string) =>
    (await db
      .prepare("SELECT status, stop_reason, stopped_at, no_reply_due_at FROM sequence_enrollment WHERE id = ?")
      .get(id)) as {
      status: string;
      stop_reason: string | null;
      stopped_at: number | null;
      no_reply_due_at: number | null;
    };

  const getOut = async (id: string) =>
    (await db.prepare("SELECT status, last_error FROM outbound_queue WHERE id = ?").get(id)) as {
      status: string;
      last_error: string | null;
    };

  it("cancels queued & needs_approval rows, stops active enrollments, clears no_reply_due_at, and leaves others intact", async () => {
    const seqA = await makeSequence("Seq A", ["a1", "a2"]);
    const seqB = await makeSequence("Seq B", ["b1", "b2"]);

    const l1 = await makeLead("919811110001"); // queued row
    const l2 = await makeLead("919811110002"); // needs_approval row
    const l3 = await makeLead("919811110003"); // already claimed row
    const l4 = await makeLead("919811110004"); // already sent row (waiting no-reply)
    const l5 = await makeLead("919811110005"); // in other sequence B

    const e1 = await enroll(seqA, l1);
    const e2 = await enroll(seqA, l2);
    const e3 = await enroll(seqA, l3);
    const e4 = await enroll(seqA, l4);
    const e5 = await enroll(seqB, l5);

    const o1 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e1)) as { id: string };
    const o2 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e2)) as { id: string };
    const o3 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e3)) as { id: string };
    const o4 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e4)) as { id: string };
    const o5 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e5)) as { id: string };

    // Put o2 in needs_approval, o3 in claimed, o4 in sent with no_reply_due_at set on e4.
    await db.prepare("UPDATE outbound_queue SET status = 'needs_approval' WHERE id = ?").run(o2.id);
    await db
      .prepare("UPDATE outbound_queue SET status = 'claimed', claimed_by_device_id = ?, claim_expires_at = ? WHERE id = ?")
      .run(devId, Date.now() + 60_000, o3.id);
    await db.prepare("UPDATE outbound_queue SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), o4.id);
    await db.prepare("UPDATE sequence_enrollment SET no_reply_due_at = ? WHERE id = ?").run(Date.now() + 3600_000, e4);

    // Non-disable PATCH omits stoppedEnrollments / cancelledQueued
    const renameRes = await patchSeq(seqA, { name: "Seq A Renamed" });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().stoppedEnrollments).toBeUndefined();
    expect(renameRes.json().cancelledQueued).toBeUndefined();
    expect(renameRes.json().activeEnrollments).toBe(4);

    // Now disable Seq A
    const offRes = await patchSeq(seqA, { enabled: false });
    expect(offRes.statusCode, offRes.body).toBe(200);
    const body = offRes.json();
    expect(body.enabled).toBe(false);
    expect(body.stoppedEnrollments).toBe(4);
    expect(body.cancelledQueued).toBe(2);
    expect(body.activeEnrollments).toBe(0);

    // Verify Seq A enrollments stopped and no_reply_due_at cleared
    for (const eid of [e1, e2, e3, e4]) {
      const e = await getEnr(eid);
      expect(e.status).toBe("stopped");
      expect(e.stop_reason).toBe("sequence_disabled");
      expect(e.stopped_at).not.toBeNull();
      expect(e.no_reply_due_at).toBeNull();
    }

    // Waiting rows cancelled with sequence_disabled
    expect(await getOut(o1.id)).toEqual({ status: "cancelled", last_error: "sequence_disabled" });
    expect(await getOut(o2.id)).toEqual({ status: "cancelled", last_error: "sequence_disabled" });

    // Claimed and sent rows untouched
    expect((await getOut(o3.id)).status).toBe("claimed");
    expect((await getOut(o4.id)).status).toBe("sent");

    // Other sequence untouched
    expect((await getEnr(e5)).status).toBe("active");
    expect((await getOut(o5.id)).status).toBe("queued");
  });

  it("re-enabling does not resurrect stopped enrollments and allows new enrollments", async () => {
    const seq = await makeSequence("Re-enable test", ["s1", "s2"]);
    const l1 = await makeLead("919811110011");
    const l2 = await makeLead("919811110012");

    const e1 = await enroll(seq, l1);
    const offRes = await patchSeq(seq, { enabled: false });
    expect(offRes.statusCode).toBe(200);
    expect((await getEnr(e1)).status).toBe("stopped");

    const onRes = await patchSeq(seq, { enabled: true });
    expect(onRes.statusCode).toBe(200);
    expect(onRes.json().enabled).toBe(true);
    expect(onRes.json().stoppedEnrollments).toBeUndefined();
    expect(onRes.json().cancelledQueued).toBeUndefined();
    expect(onRes.json().activeEnrollments).toBe(0);
    expect((await getEnr(e1)).status).toBe("stopped");
    expect((await getEnr(e1)).stop_reason).toBe("sequence_disabled");

    // New lead can enroll normally
    const e2 = await enroll(seq, l2);
    expect((await getEnr(e2)).status).toBe("active");
    // Stopped lead can also re-enroll
    const e3 = await enroll(seq, l1);
    expect((await getEnr(e3)).status).toBe("active");
  });

  it("claimNext cancels a queued sequence row for a disabled sequence, stops its enrollment, and skips to the next eligible row", async () => {
    const seqDisabled = await makeSequence("Stale disabled", ["stale"]);
    const seqActive = await makeSequence("Still active", ["fresh"]);
    const l1 = await makeLead("919811110021");
    const l2 = await makeLead("919811110022");

    const e1 = await enroll(seqDisabled, l1);
    const o1 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e1)) as { id: string };
    // Simulate a stray queued row on a disabled sequence (bypass PATCH handler).
    await db.prepare("UPDATE sequence SET enabled = 0 WHERE id = ?").run(seqDisabled);

    const e2 = await enroll(seqActive, l2);
    const o2 = (await db.prepare("SELECT id FROM outbound_queue WHERE enrollment_id = ?").get(e2)) as { id: string };

    // Make o1 older than o2 so claimNext sees it first.
    await db.prepare("UPDATE outbound_queue SET due_at = ?, earliest_due_at = ? WHERE id = ?").run(Date.now() - 10_000, Date.now() - 10_000, o1.id);
    await db.prepare("UPDATE outbound_queue SET due_at = ?, earliest_due_at = ? WHERE id = ?").run(Date.now() - 5_000, Date.now() - 5_000, o2.id);

    const claimed = await claimNext(db, devId, Date.now());
    expect(claimed.item).not.toBeNull();
    expect(claimed.item!.outboundId).toBe(o2.id);

    expect(await getOut(o1.id)).toEqual({ status: "cancelled", last_error: "sequence_disabled" });
    expect((await getEnr(e1)).status).toBe("stopped");
    expect((await getEnr(e1)).stop_reason).toBe("sequence_disabled");
  });

  it("acking an in-flight claimed step after disabling records it as sent, does not queue the next step, and keeps the enrollment stopped", async () => {
    const seq = await makeSequence("In-flight test", ["step1", "step2"]);
    const lead = await makeLead("919811110031");
    const e = await enroll(seq, lead);
    const item = (await claimDue())!;
    expect(item.body).toBe("step1");

    // Disable sequence while step1 is claimed
    const offRes = await patchSeq(seq, { enabled: false });
    expect(offRes.statusCode).toBe(200);
    expect(offRes.json().stoppedEnrollments).toBe(1);
    expect(offRes.json().cancelledQueued).toBe(0);

    await ack(item);
    expect((await getOut(item.outboundId)).status).toBe("sent");
    expect((await getEnr(e)).status).toBe("stopped");
    expect((await getEnr(e)).stop_reason).toBe("sequence_disabled");

    const count = (await db.prepare("SELECT COUNT(*) as c FROM outbound_queue WHERE enrollment_id = ?").get(e)) as { c: number };
    expect(count.c).toBe(1);
  });

  it("ack defense-in-depth stops an active enrollment when sequence.enabled is 0 in DB", async () => {
    const seq = await makeSequence("In-flight DB race", ["step1", "step2"]);
    const lead = await makeLead("919811110032");
    const e = await enroll(seq, lead);
    const item = (await claimDue())!;

    // Simulate race: sequence flipped to 0 while enrollment still active
    await db.prepare("UPDATE sequence SET enabled = 0 WHERE id = ?").run(seq);
    await db.prepare("UPDATE sequence_enrollment SET no_reply_due_at = ? WHERE id = ?").run(Date.now() + 3600_000, e);

    await ack(item);
    expect((await getOut(item.outboundId)).status).toBe("sent");
    const enr = await getEnr(e);
    expect(enr.status).toBe("stopped");
    expect(enr.stop_reason).toBe("sequence_disabled");
    expect(enr.no_reply_due_at).toBeNull();

    const count = (await db.prepare("SELECT COUNT(*) as c FROM outbound_queue WHERE enrollment_id = ?").get(e)) as { c: number };
    expect(count.c).toBe(1);
  });

  it("refuses retrying a failed step of a disabled sequence with 409 sequence_disabled", async () => {
    const seq = await makeSequence("Retry blocked", ["s1", "s2"]);
    const lead = await makeLead("919811110041");
    await enroll(seq, lead);
    const item = (await claimDue())!;
    await failPerm(item);

    // Disable sequence after the step failed (enrollment was stopped with step_failed)
    const offRes = await patchSeq(seq, { enabled: false });
    expect(offRes.statusCode).toBe(200);

    const retryRes = await app.inject({
      method: "POST",
      url: `/api/v1/outbound/${item.outboundId}/retry`,
      headers: h,
    });
    expect(retryRes.statusCode).toBe(409);
    expect(retryRes.json().error.code).toBe("sequence_disabled");
    expect((await getOut(item.outboundId)).status).toBe("failed");

    // Also blocks retrying a needs_review row whose enrollment is still active when sequence is disabled in DB
    const seq2 = await makeSequence("Retry review blocked", ["r1", "r2"]);
    const lead2 = await makeLead("919811110042");
    await enroll(seq2, lead2);
    const item2 = (await claimDue())!;
    const u = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${item2.outboundId}/uncertain`,
      headers: devHeaders,
      payload: { claimToken: item2.claimToken, detail: "timeout" },
    });
    expect(u.statusCode).toBe(200);
    await db.prepare("UPDATE sequence SET enabled = 0 WHERE id = ?").run(seq2);

    const retryRes2 = await app.inject({
      method: "POST",
      url: `/api/v1/outbound/${item2.outboundId}/retry`,
      headers: h,
    });
    expect(retryRes2.statusCode).toBe(409);
    expect(retryRes2.json().error.code).toBe("sequence_disabled");
  });

  it("GET /sequences and GET /sequences/:id report activeEnrollments accurately before and after disabling", async () => {
    const seq = await makeSequence("Count check", ["s1", "s2"]);
    const l1 = await makeLead("919811110051");
    const l2 = await makeLead("919811110052");

    // Initially 0
    let list = (await app.inject({ method: "GET", url: "/api/v1/sequences", headers: h })).json().items as any[];
    expect(list.find((s) => s.id === seq).activeEnrollments).toBe(0);
    let detail = (await app.inject({ method: "GET", url: `/api/v1/sequences/${seq}`, headers: h })).json();
    expect(detail.activeEnrollments).toBe(0);

    await enroll(seq, l1);
    await enroll(seq, l2);

    list = (await app.inject({ method: "GET", url: "/api/v1/sequences", headers: h })).json().items as any[];
    expect(list.find((s) => s.id === seq).activeEnrollments).toBe(2);
    detail = (await app.inject({ method: "GET", url: `/api/v1/sequences/${seq}`, headers: h })).json();
    expect(detail.activeEnrollments).toBe(2);

    const offRes = await patchSeq(seq, { enabled: false });
    expect(offRes.statusCode).toBe(200);
    expect(offRes.json().activeEnrollments).toBe(0);

    list = (await app.inject({ method: "GET", url: "/api/v1/sequences", headers: h })).json().items as any[];
    expect(list.find((s) => s.id === seq).activeEnrollments).toBe(0);
    detail = (await app.inject({ method: "GET", url: `/api/v1/sequences/${seq}`, headers: h })).json();
    expect(detail.activeEnrollments).toBe(0);
  });
});
