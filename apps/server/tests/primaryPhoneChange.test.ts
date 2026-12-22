import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// 2026-12-18 complaint (real-estate agency, Noida): a buyer asked to be messaged on a new number.
// Staff added it and made it Primary, but drip steps and scheduled reminders already in the queue
// kept the old number copied onto them when they were queued, and went to the old number.

describe("changing a lead's primary number moves waiting messages to it", () => {
  let app: FastifyInstance;
  let db: Db;
  let h: Record<string, string>;
  const devTok = "dev-token-primary-123456";
  const devId = "dev_primary_1";
  const OLD = "+919811200001";
  const NEW = "+919811200002";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const s = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "Asia/Kolkata", defaultCountry: "IN" });
    h = { cookie: "leaddesk_session=" + s.cookies[0]!.value, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)").run(devId, sha256(devTok), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL").run(devId, now + 6 * 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  async function makeLead(phone = OLD) {
    const r = await app.inject({ method: "POST", url: "/api/v1/leads", headers: h, payload: { displayName: "Buyer " + phone, phoneE164: phone, stageId: "stg_new" } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().id as string;
  }
  async function phones(leadId: string) {
    return (await db.prepare("SELECT id, e164, is_primary FROM phone_identity WHERE lead_id = ? ORDER BY created_at").all(leadId)) as { id: string; e164: string; is_primary: number }[];
  }
  async function addPhone(leadId: string, e164: string, primary = false) {
    const r = await app.inject({ method: "POST", url: "/api/v1/leads/" + leadId + "/phones", headers: h, payload: { e164, primary } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json();
  }
  async function makePrimary(phoneId: string) {
    const r = await app.inject({ method: "PATCH", url: "/api/v1/phones/" + phoneId, headers: h, payload: { primary: true } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  }
  async function enroll(leadId: string) {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers: h, payload: { name: "Site visit " + Math.random() } })).json().id as string;
    await app.inject({ method: "PUT", url: "/api/v1/sequences/" + seq + "/steps", headers: h, payload: { steps: [{ delaySeconds: 0, body: "Hi, site visit details" }, { delaySeconds: 86400, body: "Reminder" }] } });
    const r = await app.inject({ method: "POST", url: "/api/v1/sequences/" + seq + "/enrollments", headers: { ...h, "Idempotency-Key": "e-" + Math.random() }, payload: { leadId } });
    expect(r.statusCode, r.body).toBe(201);
  }
  async function schedule(leadId: string) {
    const r = await app.inject({ method: "POST", url: "/api/v1/scheduled-messages", headers: { ...h, "idempotency-key": "s-" + Math.random() }, payload: { leadId, body: "See you at the site tomorrow 11 AM", dueAt: new Date(Date.now() + 86400_000).toISOString() } });
    expect(r.statusCode, r.body).toBe(201);
  }
  type Row = { id: string; kind: string; status: string; phone_id: string | null; to_e164: string | null; to_jid: string | null; needs_resolve: number };
  const rows = async (leadId: string) => (await db.prepare("SELECT id, kind, status, phone_id, to_e164, to_jid, needs_resolve FROM outbound_queue WHERE lead_id = ? ORDER BY kind").all(leadId)) as Row[];

  it("'Make Primary' on another number moves the queued drip step and scheduled reminder to it", async () => {
    const lead = await makeLead();
    await enroll(lead);
    await schedule(lead);
    const added = await addPhone(lead, NEW);
    expect((await rows(lead)).every((r) => r.to_e164 === OLD)).toBe(true);

    const res = await makePrimary(added.id);
    expect(res.primary).toBe(true);
    expect(res.queuedRetargeted).toBe(2);
    const after = await rows(lead);
    expect(after).toHaveLength(2);
    for (const r of after) {
      expect(r.status).toBe("queued");
      expect(r.to_e164).toBe(NEW);
      expect(r.phone_id).toBe(added.id);
      expect(r.needs_resolve).toBe(1);
    }
  });

  it("adding a new number directly as primary does the same", async () => {
    const lead = await makeLead();
    await schedule(lead);
    const added = await addPhone(lead, NEW, true);
    expect(added.primary).toBe(true);
    expect(added.queuedRetargeted).toBe(1);
    expect((await rows(lead))[0]!.to_e164).toBe(NEW);
  });

  it("adding a number that is not primary leaves waiting messages on the current primary", async () => {
    const lead = await makeLead();
    await schedule(lead);
    const added = await addPhone(lead, NEW, false);
    expect(added.queuedRetargeted).toBeUndefined();
    expect((await rows(lead))[0]!.to_e164).toBe(OLD);
  });

  it("uses the new number's WhatsApp id when it has one (hidden-number @lid)", async () => {
    const lead = await makeLead();
    await schedule(lead);
    const added = await addPhone(lead, NEW);
    await db.prepare("UPDATE phone_identity SET wa_lid = '555000111222@lid' WHERE id = ?").run(added.id);
    await makePrimary(added.id);
    const r = (await rows(lead))[0]!;
    expect(r.to_jid).toBe("555000111222@lid");
    expect(r.needs_resolve).toBe(0);
    expect(r.to_e164).toBe(NEW);
  });

  it("a message the sender already claimed is left alone; failed and needs_review rows move so a Retry uses the new number", async () => {
    const lead = await makeLead();
    await enroll(lead);
    await schedule(lead);
    const send = await app.inject({ method: "POST", url: "/api/v1/leads/" + lead + "/send", headers: { ...h, "idempotency-key": "m-" + Math.random() }, payload: { body: "hello" } });
    expect(send.statusCode).toBe(201);
    // Claim the manual send (highest priority): it is now in the sender's hands.
    await db.prepare("UPDATE outbound_queue SET due_at = ?, earliest_due_at = ? WHERE status = 'queued' AND kind <> 'scheduled'").run(Date.now() - 1000, Date.now() - 1000);
    const claimed = await claimNext(db, devId, Date.now());
    expect(claimed.item?.kind).toBe("manual");
    const seqRow = (await rows(lead)).find((r) => r.kind === "sequence")!;
    const schRow = (await rows(lead)).find((r) => r.kind === "scheduled")!;
    await db.prepare("UPDATE outbound_queue SET status = 'failed' WHERE id = ?").run(seqRow.id);
    await db.prepare("UPDATE outbound_queue SET status = 'needs_review' WHERE id = ?").run(schRow.id);

    const added = await addPhone(lead, NEW);
    const res = await makePrimary(added.id);
    expect(res.queuedRetargeted).toBe(2);
    const after = await rows(lead);
    expect(after.find((r) => r.kind === "manual")!.to_e164).toBe(OLD);
    expect(after.find((r) => r.kind === "manual")!.status).toBe("claimed");
    expect(after.find((r) => r.kind === "sequence")!.to_e164).toBe(NEW);
    expect(after.find((r) => r.kind === "scheduled")!.to_e164).toBe(NEW);

    const retry = await app.inject({ method: "POST", url: "/api/v1/outbound/" + seqRow.id + "/retry", headers: h });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().toE164).toBe(NEW);
  });

  it("sent history keeps the number it was sent to, and other leads are untouched", async () => {
    const lead = await makeLead();
    const other = await makeLead("+919811200009");
    await schedule(other);
    await schedule(lead);
    const mine = (await rows(lead))[0]!;
    await db.prepare("UPDATE outbound_queue SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), mine.id);
    const added = await addPhone(lead, NEW);
    const res = await makePrimary(added.id);
    expect(res.queuedRetargeted).toBe(0);
    expect((await rows(lead))[0]!.to_e164).toBe(OLD);
    expect((await rows(other))[0]!.to_e164).toBe("+919811200009");
  });

  it("setting the current primary as primary again changes nothing", async () => {
    const lead = await makeLead();
    await schedule(lead);
    const primary = (await phones(lead)).find((p) => p.is_primary)!;
    const res = await makePrimary(primary.id);
    expect(res.queuedRetargeted).toBe(0);
    expect((await rows(lead))[0]!.to_e164).toBe(OLD);
  });

  it("after the switch, the old number can be deleted (no waiting message points at it any more)", async () => {
    const lead = await makeLead();
    await schedule(lead);
    const oldPhone = (await phones(lead))[0]!;
    const added = await addPhone(lead, NEW);
    const blocked = await app.inject({ method: "DELETE", url: "/api/v1/phones/" + oldPhone.id, headers: h });
    expect(blocked.statusCode).toBe(409);
    await makePrimary(added.id);
    const del = await app.inject({ method: "DELETE", url: "/api/v1/phones/" + oldPhone.id, headers: h });
    expect(del.statusCode, del.body).toBe(200);
    expect((await rows(lead))[0]!.to_e164).toBe(NEW);
  });
});
