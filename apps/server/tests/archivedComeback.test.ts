import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { cameBackNote, reopenArchivedOnMessage, restoreLead } from "../src/leadRestore.js";
import { archivedDuplicatesText, restoreBulkBody, restoredText } from "../../web/src/leadRestore.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// R1 (2026-12-08, fitness studio): a member archived in September wrote "Diwali offer chal raha
// hai?" today. The message went to the hidden archived lead, nobody saw it, there was no way to
// un-archive, and adding the number again said "already exists".
describe("archived lead comes back (R1)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-restore-123456";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "Asia/Kolkata", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_r', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = 'dev_r', lease_until = ?, grace_until = NULL WHERE id = 1").run(now + 3600_000);
  });
  afterEach(async () => {
    await app.close();
  });

  async function archivedLead(phone: string, name = "Riya", archivedAgoMs = 60 * 24 * 3600_000): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: name, phoneE164: `+${phone}`, stageId: "stg_lost" } });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().id as string;
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${id}/archive`, headers })).statusCode).toBe(200);
    await db.prepare("UPDATE lead SET archived_at = ? WHERE id = ?").run(Date.now() - archivedAgoMs, id);
    return id;
  }

  function inbound(phone: string, body: string, waTimestamp = new Date(Date.now() + 1000).toISOString()) {
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: `false_${phone}@c.us_${Math.random().toString(36).slice(2)}`, chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null,
        senderPhoneUser: phone, fromMe: false, body, waTimestamp, chatKind: "direct",
        fromJid: `${phone}@c.us`, toJid: "operator@c.us",
      },
    });
  }

  const row = async (id: string) =>
    (await db.prepare("SELECT archived_at, stage_id, follow_up_at, follow_up_note, do_not_message FROM lead WHERE id = ?").get(id)) as {
      archived_at: number | null; stage_id: string; follow_up_at: number | null; follow_up_note: string | null; do_not_message: number;
    };

  async function boardIds(): Promise<string[]> {
    const b = (await app.inject({ method: "GET", url: "/api/v1/leads/board", headers })).json();
    return (b.items as { id: string }[]).map((c) => c.id);
  }

  it("a customer message brings the archived lead back on the board and into today's call list", async () => {
    const id = await archivedLead("919800000101");
    expect(await boardIds()).not.toContain(id);
    const res = await inbound("919800000101", "Diwali offer chal raha hai? Mujhe 3 month ka plan chahiye");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().leadId).toBe(id); // same lead, history kept, no duplicate
    const r = await row(id);
    expect(r.archived_at).toBeNull();
    expect(r.stage_id).toBe("stg_lost"); // old stage kept
    expect(r.follow_up_at).not.toBeNull();
    expect(r.follow_up_note).toBe('Came back after being archived: "Diwali offer chal raha hai? Mujhe 3 month ka plan chahiye"');
    expect(await boardIds()).toContain(id);
    const due = (await app.inject({ method: "GET", url: "/api/v1/leads/follow-ups?scope=due", headers })).json();
    expect(JSON.stringify(due)).toContain(id);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM lead").get() as { n: number }).n).toBe(1);
  });

  it("STOP, do-not-message leads and backfilled old messages keep the lead archived", async () => {
    const stopper = await archivedLead("919800000102", "A");
    await inbound("919800000102", "STOP");
    expect((await row(stopper)).archived_at).not.toBeNull();
    expect((await row(stopper)).do_not_message).toBe(1);
    // Opting back in clears the keyword opt-out, so that message does reopen the lead.
    await inbound("919800000102", "START", new Date(Date.now() + 5000).toISOString());
    expect(await row(stopper)).toMatchObject({ archived_at: null, do_not_message: 0 });

    const blocked = await archivedLead("919800000103", "B");
    await db.prepare("UPDATE lead SET do_not_message = 1, do_not_message_reason = 'manual' WHERE id = ?").run(blocked);
    await inbound("919800000103", "hello");
    expect((await row(blocked)).archived_at).not.toBeNull();

    // A message written before the lead was archived (backfill) does not reopen it.
    const old = await archivedLead("919800000104", "C", 60_000);
    await inbound("919800000104", "old message", new Date(Date.now() - 10 * 60_000).toISOString());
    expect((await row(old)).archived_at).not.toBeNull();
  });

  it("an existing earlier follow-up is kept; a later one is pulled to now", async () => {
    const id = await archivedLead("919800000105");
    const earlier = Date.now() - 3600_000;
    await db.prepare("UPDATE lead SET follow_up_at = ?, follow_up_note = 'call about PT' WHERE id = ?").run(earlier, id);
    await inbound("919800000105", "hi");
    expect(await row(id)).toMatchObject({ archived_at: null, follow_up_at: earlier, follow_up_note: "call about PT" });

    const later = await archivedLead("919800000106", "D");
    await db.prepare("UPDATE lead SET follow_up_at = ? WHERE id = ?").run(Date.now() + 30 * 24 * 3600_000, later);
    const before = Date.now();
    await inbound("919800000106", "hi");
    const r = await row(later);
    expect(r.follow_up_at).toBeGreaterThanOrEqual(before);
    expect(r.follow_up_at).toBeLessThanOrEqual(Date.now());
  });

  it("POST /leads/:id/restore un-archives; merged duplicates refuse; unknown is 404", async () => {
    const id = await archivedLead("919800000107");
    const res = await app.inject({ method: "POST", url: `/api/v1/leads/${id}/restore`, headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().restored).toBe(true);
    expect(res.json().lead.archivedAt).toBeNull();
    const again = await app.inject({ method: "POST", url: `/api/v1/leads/${id}/restore`, headers });
    expect(again.json().restored).toBe(false);

    const keep = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Keep" } })).json().id;
    const gone = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Gone" } })).json().id;
    await db.prepare("UPDATE lead SET archived_at = ?, merged_into = ? WHERE id = ?").run(Date.now(), keep, gone);
    const merged = await app.inject({ method: "POST", url: `/api/v1/leads/${gone}/restore`, headers });
    expect(merged.statusCode).toBe(409);
    expect(merged.json().error.details.mergedInto).toBe(keep);
    expect((await app.inject({ method: "POST", url: "/api/v1/leads/led_nope/restore", headers })).statusCode).toBe(404);
    expect(await restoreLead(db, gone, Date.now())).toBe("merged");
  });

  it("adding the number again says it is archived and which lead it is", async () => {
    const id = await archivedLead("919800000108");
    const res = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Riya again", phoneE164: "+919800000108" } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toEqual({ leadId: id, archived: true });
    expect(res.json().error.message).toMatch(/archived lead \("Riya"\)/);

    await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Live", phoneE164: "+919800000109" } });
    const live = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Live 2", phoneE164: "+919800000109" } });
    expect(live.statusCode).toBe(409);
    expect(live.json().error.details.archived).toBe(false);
  });

  it("import flags archived duplicates and bulk restore brings them back", async () => {
    const a = await archivedLead("919800000110", "E");
    const b = await archivedLead("919800000111", "F");
    await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "G", phoneE164: "+919800000112" } });
    const csv = "name,phone\nE,9800000110\nF,+91 98000 00111\nG,9800000112\nNew,9800000113\n";
    const pre = (await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { csv, dryRun: true } })).json();
    expect(pre.duplicateCount).toBe(3);
    expect(pre.archivedDuplicateCount).toBe(2);
    expect([...pre.archivedDuplicateIds].sort()).toEqual([a, b].sort());
    expect(pre.duplicates.filter((d: { archived: boolean }) => d.archived)).toHaveLength(2);

    const bulk = await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: restoreBulkBody([a, b, a]) });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect(bulk.json()).toMatchObject({ matched: 2, changed: 2, skippedCount: 0 });
    expect((await row(a)).archived_at).toBeNull();
    // Filter-based restore needs includeArchived; already-restored leads are skipped.
    const viaFilter = await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { action: "restore", filter: { includeArchived: true, stageId: "stg_lost" } } });
    expect(viaFilter.json()).toMatchObject({ changed: 0, skippedCount: 2 });
  });

  it("reopenArchivedOnMessage helper and note text", async () => {
    expect(cameBackNote("  hi\n\nthere ")).toBe('Came back after being archived: "hi there"');
    expect(cameBackNote("")).toBe("Came back after being archived");
    expect(cameBackNote("x".repeat(400)).length).toBeLessThanOrEqual(160);
    const id = await archivedLead("919800000114");
    expect(await reopenArchivedOnMessage(db, { leadId: id, text: "hi", waTimestampMs: Date.now(), nowMs: Date.now() })).toBe(true);
    expect(await reopenArchivedOnMessage(db, { leadId: id, text: "hi", waTimestampMs: Date.now(), nowMs: Date.now() })).toBe(false);
  });

  it("archiving an archived lead again keeps the first archive date", async () => {
    const id = await archivedLead("919800000115");
    const first = (await row(id)).archived_at;
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${id}/archive`, headers })).statusCode).toBe(200);
    expect((await row(id)).archived_at).toBe(first);
  });

  it("web helpers", () => {
    expect(restoreBulkBody(["a", "b", "a"])).toEqual({ ids: ["a", "b"], action: "restore" });
    expect(archivedDuplicatesText(0)).toBe("");
    expect(archivedDuplicatesText(undefined)).toBe("");
    expect(archivedDuplicatesText(1)).toMatch(/^1 of these numbers belongs/);
    expect(archivedDuplicatesText(1200)).toMatch(/^1,200 of these numbers belong/);
    expect(restoredText(0)).toMatch(/Nothing restored/);
    expect(restoredText(1)).toBe("1 lead is back on the board.");
    expect(restoredText(25)).toBe("25 leads are back on the board.");
  });
});
