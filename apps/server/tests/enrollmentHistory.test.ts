import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import { getLeadCard } from "../src/crm.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// N18: an enrollment that stopped (e.g. "lead replied" after Day 0) vanished from the lead page,
// the board and the WhatsApp panel, so it looked like the sequence was never assigned.
// Re-enroll helper: start a lead again at a later step (Day 1) without resending Day 0.
describe("ended sequences stay visible (N18) + startAtStep", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-hist-123456";
  let seqId: string;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_h', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = 'dev_h', lease_until = ?, grace_until = NULL WHERE id = 1").run(now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
    seqId = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "FLOVAX" } })).json().id;
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps: [
      { delaySeconds: 0, body: "Day 0 hello" }, { delaySeconds: 86400, body: "Day 1 catalog" }, { delaySeconds: 86400, body: "Day 2 offer" },
    ] } });
  });
  afterEach(async () => {
    await app.close();
  });

  const newLead = async (phone: string) =>
    (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Lakshya", phoneE164: `+${phone}`, stageId: "stg_new" } })).json().id as string;
  const enroll = (leadId: string, extra: Record<string, unknown> = {}, key = Math.random().toString(36).slice(2)) =>
    app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": key }, payload: { leadId, ...extra } });

  async function sendNext(phone: string) {
    const c = await claimNext(db, "dev_h", Date.now());
    expect(c.item).toBeTruthy();
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${c.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: c.item!.claimToken, toJid: `${phone}@c.us`, waMessageId: `true_${phone}@c.us_${Math.random().toString(36).slice(2, 12).toUpperCase()}` },
    });
    expect(ack.statusCode).toBe(200);
    return c.item!;
  }

  it("a drip stopped by a reply shows its reason on /enrollments, the board card and the extension card", async () => {
    const phone = "919800000201";
    const leadId = await newLead(phone);
    expect((await enroll(leadId)).statusCode).toBe(201);
    await sendNext(phone);
    const reply = await app.inject({
      method: "POST", url: "/api/v1/extension/inbound", headers: { authorization: `Bearer ${deviceToken}` },
      payload: { waMessageId: `false_${phone}@c.us_REPLY1`, chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null, senderPhoneUser: phone,
        fromMe: false, body: "Haan bhejo", waTimestamp: new Date(Date.now() + 1000).toISOString(), chatKind: "direct", fromJid: `${phone}@c.us`, toJid: "operator@c.us" },
    });
    expect(reply.statusCode).toBe(200);

    const items = (await app.inject({ method: "GET", url: `/api/v1/enrollments?leadId=${leadId}`, headers })).json().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      status: "stopped", stopReason: "replied", stepsSent: 1, totalSteps: 3,
      summary: "Stopped after step 1 of 3 — lead replied", completedAt: null,
    });
    expect(items[0].stoppedAt).toEqual(expect.any(String));

    const board = (await app.inject({ method: "GET", url: "/api/v1/leads/board", headers })).json();
    const card = board.items.find((l: any) => l.id === leadId);
    expect(card.enrollment).toBeNull();
    expect(card.lastEnrollment).toMatchObject({ sequenceId: seqId, sequenceName: "FLOVAX", status: "stopped", stopReason: "replied", stepsSent: 1, totalSteps: 3 });

    const ext = await getLeadCard(db, leadId);
    expect(ext?.lastEnrollment?.summary).toBe("Stopped after step 1 of 3 — lead replied");
  });

  it("re-enroll at step 2 sends Day 1 now (not Day 0 again) and the card shows it running", async () => {
    const phone = "919800000202";
    const leadId = await newLead(phone);
    expect((await enroll(leadId)).statusCode).toBe(201);
    await sendNext(phone);
    expect((await app.inject({ method: "POST", url: `/api/v1/enrollments/${(await db.prepare("SELECT id FROM sequence_enrollment WHERE lead_id = ?").get(leadId) as any).id}/cancel`, headers })).statusCode).toBe(200);

    const res = await enroll(leadId, { startAtStep: 2 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().startAtStep).toBe(2);
    const queued = await db.prepare("SELECT body, due_at FROM outbound_queue WHERE lead_id = ? AND status = 'queued'").all(leadId) as any[];
    expect(queued).toHaveLength(1);
    expect(queued[0].body).toBe("Day 1 catalog");
    expect(queued[0].due_at).toBeLessThanOrEqual(Date.now());
    const sent = await sendNext(phone);
    expect(sent.body).toBe("Day 1 catalog");
    // next one is Day 2, a day later
    const next = await db.prepare("SELECT body, due_at FROM outbound_queue WHERE lead_id = ? AND status = 'queued'").get(leadId) as any;
    expect(next.body).toBe("Day 2 offer");
    expect(next.due_at).toBeGreaterThan(Date.now() + 86_000_000);

    const card = await getLeadCard(db, leadId);
    expect(card?.enrollment?.stepNumber).toBe(3);
    expect(card?.lastEnrollment).toBeNull();
  });

  it("startAtStep is validated (web and extension routes)", async () => {
    const leadId = await newLead("919800000203");
    expect((await enroll(leadId, { startAtStep: 0 })).statusCode).toBe(400);
    expect((await enroll(leadId, { startAtStep: "two" })).statusCode).toBe(400);
    const tooFar = await enroll(leadId, { startAtStep: 9 });
    expect(tooFar.statusCode).toBe(400);
    expect(tooFar.json().error.code).toBe("invalid_step");
    const ext = await app.inject({
      method: "POST", url: `/api/v1/extension/crm/leads/${leadId}/enroll`,
      headers: { authorization: `Bearer ${deviceToken}`, "Idempotency-Key": "ext-resume-1" },
      payload: { sequenceId: seqId, startAtStep: 3 },
    });
    expect(ext.statusCode, ext.body).toBe(201);
    const q = await db.prepare("SELECT body FROM outbound_queue WHERE lead_id = ? AND status = 'queued'").get(leadId) as any;
    expect(q.body).toBe("Day 2 offer");
  });

  it("a completed drip says Completed with completedAt", async () => {
    const phone = "919800000204";
    const leadId = await newLead(phone);
    await db.prepare("UPDATE sequence_step SET delay_seconds = 0 WHERE sequence_id = ?").run(seqId);
    expect((await enroll(leadId)).statusCode).toBe(201);
    await sendNext(phone);
    await sendNext(phone);
    await sendNext(phone);
    const e = (await app.inject({ method: "GET", url: `/api/v1/enrollments?leadId=${leadId}`, headers })).json().items[0];
    expect(e.status).toBe("completed");
    expect(e.completedAt).toEqual(expect.any(String));
    expect(e.summary).toBe("Completed — all 3 steps sent");
  });
});
