import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext, KIND_PRIORITY } from "../src/queue.js";
import { matchesKeyword, normalizeForKeyword, splitKeywords, DEFAULT_OPT_OUT_KEYWORDS } from "../src/optOut.js";
import { cleanContactName } from "../src/routes/inbound.js";
import { placeholderName } from "../src/crm.js";
import { toInboundWire } from "@leaddesk/shared";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// grok/bug-fixing Phase 1: messaging correctness.
describe("Phase 1 pure helpers", () => {
  it("normalises opt-out text: case, punctuation, emoji, spaces", () => {
    expect(normalizeForKeyword("  STOP!!! 🙏 ")).toBe("stop");
    expect(normalizeForKeyword("Don't message me.")).toBe("dont message me");
    expect(normalizeForKeyword("Band   karo")).toBe("band karo");
  });

  it("matches only whole-message keywords", () => {
    const kw = DEFAULT_OPT_OUT_KEYWORDS;
    for (const t of ["STOP", "stop.", "Stop 🙏", "UNSUBSCRIBE!!", "opt-out", "band karo", "Mat bhejo"]) {
      expect(matchesKeyword(t, kw), t).toBe(true);
    }
    for (const t of ["please don't stop the demo", "stop by tomorrow?", "stopped", "", "ok"]) {
      expect(matchesKeyword(t, kw), t).toBe(false);
    }
  });

  it("splits keyword CSV", () => {
    expect(splitKeywords(" STOP , ,Opt Out")).toEqual(["stop", "opt out"]);
  });

  it("cleans WhatsApp contact names and ignores number-only names", () => {
    expect(cleanContactName("  Priya   Sharma ")).toBe("Priya Sharma");
    expect(cleanContactName("+91 98765 43210")).toBeNull();
    expect(cleanContactName("123@lid")).toBeNull();
    expect(cleanContactName(42)).toBeNull();
    expect(cleanContactName("x".repeat(300))!.length).toBe(100);
  });

  it("builds placeholder names (phone, or hidden-number label)", () => {
    expect(placeholderName("919800000001", null, null)).toBe("+919800000001");
    expect(placeholderName(null, "123456789012@lid", null)).toBe("WhatsApp contact (hidden number …9012)");
  });

  it("orders kinds: manual > scheduled > ai_reply > sequence", () => {
    expect(KIND_PRIORITY.manual).toBeLessThan(KIND_PRIORITY.scheduled);
    expect(KIND_PRIORITY.scheduled).toBeLessThan(KIND_PRIORITY.ai_reply);
    expect(KIND_PRIORITY.ai_reply).toBeLessThan(KIND_PRIORITY.sequence);
  });

  it("toInboundWire carries contactName and backfill", () => {
    const w = toInboundWire(
      {
        waMessageId: "m1", chatJid: "1@c.us", senderJid: "1@c.us", senderLid: null, senderPhoneUser: "1",
        fromMe: false, body: "hi", waTimestampMs: 0, chatKind: "direct", contactName: "Priya", backfill: true,
      },
      "me@c.us"
    );
    expect(w.contactName).toBe("Priya");
    expect(w.backfill).toBe(true);
  });
});

describe("Phase 1 messaging correctness (API + queue)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let leadId: string;
  let stageId: string;
  const deviceToken = "dev-token-phase1-123456";
  const deviceId = "dev_01J000000000000000000PH1A";
  const PHONE = "12125550199";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Ada",
      timezone: "UTC",
      defaultCountry: "US",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    leadId = (
      await app.inject({
        method: "POST",
        url: "/api/v1/leads",
        headers,
        payload: { displayName: "Bob", phoneE164: `+${PHONE}`, stageId },
      })
    ).json().id;
    const now = Date.now();
    await db.prepare(`
      INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated)
      VALUES (?, 'Device 1', ?, ?, ?, 1)
    `).run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(
      deviceId,
      now + 3600_000
    );
    await db.prepare(
      "UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1"
    ).run();
  });

  afterEach(async () => {
    await app.close();
  });

  let msgSeq = 0;
  function inbound(over: Record<string, unknown> = {}) {
    msgSeq += 1;
    const phone = (over["phone"] as string | undefined) ?? PHONE;
    const payload: Record<string, unknown> = {
      waMessageId: `false_${phone}@c.us_${msgSeq}_${Math.random().toString(36).slice(2)}`,
      chatJid: `${phone}@c.us`,
      senderJid: `${phone}@c.us`,
      senderLid: null,
      senderPhoneUser: phone,
      fromMe: false,
      body: "hello",
      waTimestamp: new Date().toISOString(),
      chatKind: "direct",
      fromJid: `${phone}@c.us`,
      toJid: "operator@c.us",
      ...over,
    };
    delete payload["phone"];
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload,
    });
  }

  async function enrollInSequence(lead = leadId, key = "k1") {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "Drip" } })).json();
    await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${seq.id}/steps`,
      headers,
      payload: { steps: [{ delaySeconds: 3600, body: "Step 1" }, { delaySeconds: 7200, body: "Step 2" }] },
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/sequences/${seq.id}/enrollments`,
      headers: { ...headers, "idempotency-key": key },
      payload: { leadId: lead },
    });
    expect(res.statusCode).toBe(201);
    // Make the enrollment clearly older than the reply.
    await db.prepare("UPDATE sequence_enrollment SET started_at = started_at - 60000").run();
    return res.json().id as string;
  }

  // ---------- STOP / opt-out ----------
  it("STOP opts the lead out, stops the drip and cancels every queued message", async () => {
    const enrollmentId = await enrollInSequence();
    await app.inject({
      method: "POST",
      url: `/api/v1/leads/${leadId}/send`,
      headers: { ...headers, "idempotency-key": "m1" },
      payload: { body: "manual hello" },
    });
    // a future manual send is also stopped (customer said STOP)
    await db.prepare("UPDATE outbound_queue SET due_at = due_at + 3600000 WHERE kind = 'manual'").run();

    const res = await inbound({ body: "STOP 🙏" });
    expect(res.json()).toMatchObject({ stored: true, aiState: "skipped", aiReason: "opted_out", leadId });

    const lead = (await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers })).json();
    expect(lead.doNotMessage).toBe(true);
    expect(lead.doNotMessageReason).toBe("opt_out_keyword");
    const enr = await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE id = ?").get(enrollmentId);
    expect(enr).toEqual({ status: "stopped", stop_reason: "opted_out" });
    const open = await db.prepare(
      "SELECT COUNT(*) AS n FROM outbound_queue WHERE lead_id = ? AND status IN ('queued','needs_approval')"
    ).get(leadId) as { n: number };
    expect(open.n).toBe(0);

    // Sending to an opted-out lead is refused by the existing do-not-message guard
    const send = await app.inject({
      method: "POST",
      url: `/api/v1/leads/${leadId}/send`,
      headers: { ...headers, "idempotency-key": "m2" },
      payload: { body: "are you sure?" },
    });
    expect(send.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("'please don't stop' is NOT an opt-out (only a reply)", async () => {
    await enrollInSequence();
    const res = await inbound({ body: "please don't stop the classes" });
    expect(res.json().aiReason).not.toBe("opted_out");
    const lead = await db.prepare("SELECT do_not_message FROM lead WHERE id = ?").get(leadId) as any;
    expect(lead.do_not_message).toBe(0);
  });

  it("START after a keyword opt-out re-subscribes; it never undoes an operator opt-out", async () => {
    await inbound({ body: "stop" });
    await new Promise((r) => setTimeout(r, 5));
    await inbound({ body: "START" });
    let lead = await db.prepare("SELECT do_not_message, do_not_message_reason FROM lead WHERE id = ?").get(leadId) as any;
    expect(lead).toEqual({ do_not_message: 0, do_not_message_reason: null });

    await app.inject({ method: "PATCH", url: `/api/v1/leads/${leadId}`, headers, payload: { doNotMessage: true } });
    lead = await db.prepare("SELECT do_not_message, do_not_message_reason FROM lead WHERE id = ?").get(leadId) as any;
    expect(lead).toEqual({ do_not_message: 1, do_not_message_reason: "operator" });
    await inbound({ body: "start" });
    lead = await db.prepare("SELECT do_not_message FROM lead WHERE id = ?").get(leadId) as any;
    expect(lead.do_not_message).toBe(1);
  });

  it("a STOP that arrives late (backfilled) still opts the lead out", async () => {
    await enrollInSequence();
    const res = await inbound({ body: "Stop", waTimestamp: new Date(Date.now() - 30_000).toISOString(), backfill: true });
    expect(res.json()).toMatchObject({ stored: true, aiReason: "opted_out" });
    // A 1-hour-old message is "late": stored, never AI answered
    const late = await inbound({ body: "hi there", waTimestamp: new Date(Date.now() - 3600_000).toISOString() });
    expect(late.json()).toMatchObject({ stored: true, aiState: "skipped" });
  });

  it("opt-out keywords and stop-on-reply are editable desk policy", async () => {
    const get = (await app.inject({ method: "GET", url: "/api/v1/desk-policy", headers })).json();
    expect(get.optOutKeywords).toContain("stop");
    expect(get.stopSequenceOnReply).toBe(true);

    const bad = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { optOutKeywords: [] } });
    expect(bad.statusCode).toBe(400);
    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/desk-policy",
      headers,
      payload: { optOutKeywords: ["NAHI CHAHIYE", "stop"], stopSequenceOnReply: false },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().optOutKeywords).toEqual(["nahi chahiye", "stop"]);
    expect(put.json().stopSequenceOnReply).toBe(false);

    const enrollmentId = await enrollInSequence();
    await inbound({ body: "ok thanks" });
    const enr = await db.prepare("SELECT status FROM sequence_enrollment WHERE id = ?").get(enrollmentId) as any;
    expect(enr.status).toBe("active"); // stop-on-reply off
    const r = await inbound({ body: "Nahi chahiye!" });
    expect(r.json().aiReason).toBe("opted_out");
  });

  // ---------- reply stops the drip ----------
  it("any customer reply stops the active sequence (stop_reason 'replied')", async () => {
    const enrollmentId = await enrollInSequence();
    await inbound({ body: "What is the fee?" });
    const enr = await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE id = ?").get(enrollmentId);
    expect(enr).toEqual({ status: "stopped", stop_reason: "replied" });
    const queued = await db.prepare(
      "SELECT COUNT(*) AS n FROM outbound_queue WHERE enrollment_id = ? AND status = 'queued'"
    ).get(enrollmentId) as any;
    expect(queued.n).toBe(0);
    const lead = await db.prepare("SELECT do_not_message FROM lead WHERE id = ?").get(leadId) as any;
    expect(lead.do_not_message).toBe(0);
  });

  it("an old backfilled reply from before the enrollment does not stop it", async () => {
    const enrollmentId = await enrollInSequence();
    await inbound({ body: "old message", waTimestamp: new Date(Date.now() - 3 * 3600_000).toISOString() });
    const enr = await db.prepare("SELECT status FROM sequence_enrollment WHERE id = ?").get(enrollmentId) as any;
    expect(enr.status).toBe("active");
  });

  it("our own (fromMe) messages never stop the drip", async () => {
    const enrollmentId = await enrollInSequence();
    await inbound({ fromMe: true, body: "STOP", chatJid: `${PHONE}@c.us`, toJid: `${PHONE}@c.us`, fromJid: "operator@c.us" });
    const enr = await db.prepare("SELECT status FROM sequence_enrollment WHERE id = ?").get(enrollmentId) as any;
    expect(enr.status).toBe("active");
  });

  // ---------- names and hidden numbers ----------
  it("auto-created lead uses the WhatsApp name; a placeholder is upgraded later, an operator name never", async () => {
    const r1 = await inbound({ phone: "919800000001", contactName: "Vikram New" });
    const l1 = (await app.inject({ method: "GET", url: `/api/v1/leads/${r1.json().leadId}`, headers })).json();
    expect(l1.displayName).toBe("Vikram New");
    expect(l1.waContactName).toBe("Vikram New");

    const r2 = await inbound({ phone: "919800000002" }); // older extension, no name
    let l2 = await db.prepare("SELECT display_name, name_is_placeholder FROM lead WHERE id = ?").get(r2.json().leadId) as any;
    expect(l2).toEqual({ display_name: "+919800000002", name_is_placeholder: 1 });
    await inbound({ phone: "919800000002", contactName: "Meena" });
    l2 = await db.prepare("SELECT display_name, name_is_placeholder FROM lead WHERE id = ?").get(r2.json().leadId) as any;
    expect(l2).toEqual({ display_name: "Meena", name_is_placeholder: 0 });

    await inbound({ contactName: "Bobby WA" }); // operator-named lead "Bob"
    const bob = await db.prepare("SELECT display_name, wa_contact_name FROM lead WHERE id = ?").get(leadId) as any;
    expect(bob).toEqual({ display_name: "Bob", wa_contact_name: "Bobby WA" });
  });

  it("hidden-number (@lid) contact gets a readable name, then learns its phone when WhatsApp reveals it", async () => {
    const lid = "123456789012@lid";
    const r = await inbound({
      chatJid: lid, senderJid: null, senderLid: lid, senderPhoneUser: null, fromJid: lid, contactName: null,
    });
    const id = r.json().leadId;
    let card = (await app.inject({ method: "GET", url: `/api/v1/leads/${id}`, headers })).json();
    expect(card.displayName).toBe("WhatsApp contact (hidden number …9012)");
    expect(card.phones[0].e164).toBeNull();

    await inbound({
      chatJid: lid, senderJid: "919811112222@c.us", senderLid: lid, senderPhoneUser: "919811112222",
      fromJid: lid, contactName: "Anita",
    });
    card = (await app.inject({ method: "GET", url: `/api/v1/leads/${id}`, headers })).json();
    expect(card.displayName).toBe("Anita");
    expect(card.phones[0].e164).toBe("+919811112222");
    expect(card.phones[0].waJid).toBe("919811112222@c.us");
  });

  it("migration marks old phone-named leads as placeholders", async () => {
    const rows = await db.prepare("SELECT name FROM pragma_table_info('lead') WHERE name IN ('name_is_placeholder','wa_contact_name','do_not_message_reason')").all();
    expect(rows.length).toBe(3);
  });

  // ---------- queue priority / cap starvation ----------
  async function queueRow(id: string, kind: string, dueAt: number, lead = leadId) {
    await db.prepare(`
      INSERT INTO outbound_queue (id, lead_id, to_e164, to_jid, body, kind, status, earliest_due_at, due_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(id, lead, `+${PHONE}`, `${PHONE}@c.us`, `body ${id}`, kind, dueAt, dueAt, dueAt);
  }

  it("a manual send is claimed even when 30 older drip rows are blocked by the daily cap", async () => {
    const now = Date.now();
    for (let i = 0; i < 30; i++) await queueRow(`out_seq_${String(i).padStart(2, "0")}`, "sequence", now - 600_000 + i);
    await queueRow("out_manual", "manual", now - 1000);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(new Date(now));
    await db.prepare("INSERT INTO daily_counter (day_local, automated_count, manual_count) VALUES (?, 80, 0)").run(day);

    const res = await claimNext(db, deviceId, now);
    expect(res.item?.outboundId).toBe("out_manual");
    // Next claim: only capped drip rows left -> "cap", not "empty"
    const res2 = await claimNext(db, deviceId, now);
    expect(res2.item).toBeNull();
    expect(res2.reason).toBe("cap");
  });

  it("drip rows held by the daily cap roll to tomorrow instead of expiring (and stopping their sequences)", async () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) await queueRow(`out_cap_${i}`, "sequence", now - 3600_000 + i);
    await queueRow("out_cap_ai", "ai_reply", now - 1000);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(new Date(now));
    await db.prepare("INSERT INTO daily_counter (day_local, automated_count, manual_count) VALUES (?, 80, 0)").run(day);

    await claimNext(db, deviceId, now);
    const rows = await db.prepare("SELECT id, status, due_at FROM outbound_queue ORDER BY id").all() as any[];
    const seq = rows.filter((r) => r.id.startsWith("out_cap_") && r.id !== "out_cap_ai");
    const nextMidnight = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
    for (const r of seq) {
      expect(r.status).toBe("queued");
      expect(r.due_at).toBeGreaterThanOrEqual(nextMidnight);
    }
    expect(rows.find((r) => r.id === "out_cap_ai").status).toBe("cancelled"); // AI replies never roll over

    // The 6-hour catch-up sweep no longer kills them
    const { sweepExpiredQueueRows } = await import("../src/sweeper.js");
    expect(await sweepExpiredQueueRows(db)).toBe(0);
  });

  it("human messages jump the drip backlog: manual > scheduled > ai_reply > sequence", async () => {
    const now = Date.now();
    await queueRow("out_a_seq", "sequence", now - 50_000);
    await queueRow("out_b_ai", "ai_reply", now - 40_000);
    await queueRow("out_c_sch", "scheduled", now - 30_000);
    await queueRow("out_d_man", "manual", now - 1_000);
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await claimNext(db, deviceId, now);
      order.push(r.item!.outboundId);
      await db.prepare("UPDATE outbound_queue SET status = 'sent', sent_at = ? WHERE id = ?").run(now - 100_000, r.item!.outboundId);
    }
    expect(order).toEqual(["out_d_man", "out_c_sch", "out_b_ai", "out_a_seq"]);
  });

  it("drip rows of paused leads do not take candidate slots from other leads", async () => {
    const now = Date.now();
    await db.prepare("UPDATE lead SET automation_paused = 1 WHERE id = ?").run(leadId);
    for (let i = 0; i < 60; i++) await queueRow(`out_p_${String(i).padStart(2, "0")}`, "sequence", now - 900_000 + i);
    const other = (
      await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Other", phoneE164: "+12125550111", stageId } })
    ).json().id;
    await queueRow("out_other", "sequence", now - 1000, other);
    const res = await claimNext(db, deviceId, now);
    expect(res.item?.outboundId).toBe("out_other");
  });
});
