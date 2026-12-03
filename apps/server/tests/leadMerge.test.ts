import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { mergeLeads } from "../src/merge.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// N3: the same customer as a hidden-number (@lid) lead and a phone lead.
describe("duplicate warning and lead merge (N3)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stageId: string;
  const deviceToken = "dev-token-merge-123456";
  const deviceId = "dev_01J000000000000000000MRG1";
  const LID = "987654321098@lid";
  const PHONE = "919811112222";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)")
      .run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });

  afterEach(async () => {
    await app.close();
  });

  let n = 0;
  function inbound(over: Record<string, unknown>) {
    n++;
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: `false_${LID}_M${n}`, chatJid: LID, senderJid: null, senderLid: LID, senderPhoneUser: null,
        fromMe: false, body: `msg ${n}`, waTimestamp: new Date().toISOString(), chatKind: "direct", fromJid: LID,
        toJid: "operator@c.us", contactName: null, ...over,
      },
    });
  }

  async function phoneLead(name = "Anita Verma") {
    const r = await app.inject({
      method: "POST", url: "/api/v1/leads", headers,
      payload: { displayName: name, phoneE164: `+${PHONE}`, stageId, email: "anita@example.com", tags: ["meta-lead"] },
    });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }

  async function sequence(name: string) {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name } })).json();
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps: [{ delaySeconds: 3600, body: `${name} {{first_name}}` }] } });
    return seq.id as string;
  }

  it("flags the hidden-number lead when WhatsApp reveals a phone another lead owns; merge folds everything into one lead", async () => {
    const phoneId = await phoneLead();
    await db.prepare("UPDATE desk_policy SET stop_sequence_on_reply = 0 WHERE id = 1").run();
    const hidden = (await inbound({})).json().leadId as string;
    expect(hidden).not.toBe(phoneId);

    // Phone revealed: the number belongs to the phone lead -> duplicate flag, phone not stolen.
    await inbound({ senderJid: `${PHONE}@c.us`, senderPhoneUser: PHONE, contactName: "Anita" });
    let detail = (await app.inject({ method: "GET", url: `/api/v1/leads/${hidden}`, headers })).json();
    expect(detail.possibleDuplicateOf).toBe(phoneId);
    expect(detail.phones[0].e164).toBeNull();
    const board = (await app.inject({ method: "GET", url: "/api/v1/leads/board", headers })).json();
    const card = board.items.find((c: any) => c.id === hidden);
    expect(card.possibleDuplicateOf).toBe(phoneId);

    // Both leads have an active drip: the kept one survives.
    const s1 = await sequence("Keep");
    const s2 = await sequence("Drop");
    for (const [lead, seq] of [[phoneId, s1], [hidden, s2]] as const) {
      const r = await app.inject({ method: "POST", url: `/api/v1/sequences/${seq}/enrollments`, headers: { ...headers, "Idempotency-Key": `e-${lead}` }, payload: { leadId: lead } });
      expect(r.statusCode).toBe(201);
    }

    const m = await app.inject({ method: "POST", url: `/api/v1/leads/${phoneId}/merge`, headers, payload: { otherLeadId: hidden } });
    expect(m.statusCode).toBe(200);
    const out = m.json();
    expect(out.merge.foldedPhones).toBe(1);
    expect(out.lead.phones).toHaveLength(1);
    expect(out.lead.phones[0]).toMatchObject({ e164: `+${PHONE}`, waLid: LID, primary: true });
    expect(out.lead.displayName).toBe("Anita Verma");
    expect(out.lead.email).toBe("anita@example.com");
    expect(out.lead.tags).toEqual(["meta-lead"]);
    expect(out.lead.possibleDuplicateOf).toBeNull();

    // History moved, one active enrollment, the other's queued row cancelled.
    const msgs = (await db.prepare("SELECT COUNT(*) AS c FROM message_log WHERE lead_id = ?").get(phoneId)) as { c: number };
    expect(msgs.c).toBe(2);
    const active = await db.prepare("SELECT sequence_id FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'").all(phoneId);
    expect(active).toEqual([{ sequence_id: s1 }]);
    const dropped = (await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE sequence_id = ?").get(s2)) as any;
    expect(dropped).toEqual({ status: "cancelled", stop_reason: "merged" });
    const queued = await db.prepare("SELECT body FROM outbound_queue WHERE lead_id = ? AND status = 'queued'").all(phoneId);
    expect(queued).toEqual([{ body: "Keep Anita" }]);

    // The merged lead is archived with a pointer and hidden from the board.
    const gone = (await app.inject({ method: "GET", url: `/api/v1/leads/${hidden}`, headers })).json();
    expect(gone.mergedInto).toBe(phoneId);
    expect(gone.archivedAt).not.toBeNull();

    // Later messages from either id land on the kept lead.
    const next = await inbound({ senderJid: `${PHONE}@c.us`, senderPhoneUser: PHONE });
    expect(next.json().leadId).toBe(phoneId);
    const byPhone = await inbound({ chatJid: `${PHONE}@c.us`, senderLid: null, senderJid: `${PHONE}@c.us`, senderPhoneUser: PHONE, fromJid: `${PHONE}@c.us` });
    expect(byPhone.json().leadId).toBe(phoneId);

    // Merging again is refused.
    const again = await app.inject({ method: "POST", url: `/api/v1/leads/${phoneId}/merge`, headers, payload: { otherLeadId: hidden } });
    expect(again.statusCode).toBe(409);
  });

  it("keeps a real name over a placeholder and keeps an opt-out sticky", async () => {
    const phoneId = await phoneLead("+919811112222");
    await db.prepare("UPDATE lead SET name_is_placeholder = 1 WHERE id = ?").run(phoneId);
    const hidden = (await inbound({ contactName: "Anita (Jaipur)" })).json().leadId as string;
    // The customer had sent STOP on the hidden-number chat.
    await inbound({ body: "STOP" });
    const r = await app.inject({ method: "POST", url: `/api/v1/leads/${phoneId}/merge`, headers, payload: { otherLeadId: hidden } });
    expect(r.statusCode).toBe(200);
    const lead = r.json().lead;
    expect(lead.displayName).toBe("Anita (Jaipur)");
    expect(lead.doNotMessage).toBe(true);
    expect(lead.doNotMessageReason).toBe("opt_out_keyword");
    const send = await app.inject({ method: "POST", url: `/api/v1/leads/${phoneId}/send`, headers: { ...headers, "Idempotency-Key": "m-send" }, payload: { body: "hi" } });
    expect(send.statusCode).toBe(409);
  });

  it("conflicting numbers are kept as secondary phones, not folded", async () => {
    const a = await phoneLead("Shop A");
    const b = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Shop A (2nd number)", phoneE164: "+919800000002", stageId } })).json().id;
    const res = await mergeLeads(db, a, b);
    expect(res.ok).toBe(true);
    const phones = await db.prepare("SELECT e164, is_primary FROM phone_identity WHERE lead_id = ? ORDER BY is_primary DESC").all(a);
    expect(phones).toEqual([{ e164: `+${PHONE}`, is_primary: 1 }, { e164: "+919800000002", is_primary: 0 }]);
  });

  it("validates merge requests and lets the team dismiss a false duplicate", async () => {
    const a = await phoneLead();
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${a}/merge`, headers, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${a}/merge`, headers, payload: { otherLeadId: a } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${a}/merge`, headers, payload: { otherLeadId: "led_missing" } })).statusCode).toBe(404);
    await db.prepare("UPDATE lead SET possible_duplicate_of = 'led_x' WHERE id = ?").run(a);
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${a}/dismiss-duplicate`, headers })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/v1/leads/${a}`, headers })).json().possibleDuplicateOf).toBeNull();
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/led_missing/dismiss-duplicate`, headers })).statusCode).toBe(404);
  });
});
