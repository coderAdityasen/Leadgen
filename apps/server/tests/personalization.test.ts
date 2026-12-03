import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import {
  firstName,
  greetingName,
  invalidTemplateToken,
  looksLikePlaceholderName,
  normalizeNameFallback,
  renderTemplate,
} from "../src/template.js";
import { renderStepBody } from "../src/routes/sequences.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// Leads still named after their phone / hidden number must not be greeted as "Hi +91…".
describe("message personalisation helpers", () => {
  it("detects placeholder names", () => {
    for (const n of ["+919876543210", "98765 43210", "+1 (212) 555-0199", "WhatsApp contact", "WhatsApp contact (hidden number …9012)", "1234567890@lid", "", "  "]) {
      expect(looksLikePlaceholderName(n), n).toBe(true);
    }
    for (const n of ["Priya Sharma", "Dr. Mehta", "Room 101", "A1 Traders", "Glow 24"]) {
      expect(looksLikePlaceholderName(n), n).toBe(false);
    }
  });

  it("uses the fallback for flagged or phone-like names", () => {
    expect(greetingName({ display_name: "Priya Sharma", name_is_placeholder: 0 })).toBe("Priya Sharma");
    expect(greetingName({ display_name: "Priya Sharma", name_is_placeholder: 1 })).toBe("there");
    expect(greetingName({ display_name: "+919876543210", name_is_placeholder: 0 })).toBe("there");
    expect(greetingName({ display_name: "WhatsApp contact (hidden number …1234)" }, "ji")).toBe("ji");
    expect(greetingName({ display_name: "~ Neha" })).toBe("Neha");
    expect(greetingName(null)).toBe("there");
  });

  it("first name: first word, titles kept with the next word, fallback stays whole", () => {
    expect(firstName({ display_name: "Priya Sharma" })).toBe("Priya");
    expect(firstName({ display_name: "Dr. Anil Mehta" })).toBe("Dr. Anil");
    expect(firstName({ display_name: "+919876543210" }, "dear customer")).toBe("dear customer");
  });

  it("renders both tokens and inserts $ patterns literally", () => {
    const lead = { display_name: "Bob $' & Co", name_is_placeholder: 0 };
    expect(renderTemplate("Hi {{first_name}} ({{display_name}})", lead)).toBe("Hi Bob (Bob $' & Co)");
    expect(renderTemplate("No tokens here", lead)).toBe("No tokens here");
    expect(renderStepBody("Hi {{display_name}}!", "Bob $' & Co")).toBe("Hi Bob $' & Co!");
    expect(renderStepBody("Hi {{display_name}}!", { display_name: "+12125550111", name_is_placeholder: 1 }, "friend")).toBe("Hi friend!");
  });

  it("validates tokens and fallback words", () => {
    expect(invalidTemplateToken("Hi {{display_name}} / {{first_name}}")).toBeNull();
    expect(invalidTemplateToken("Hi {{name}}")).toBe("{{name}}");
    expect(invalidTemplateToken("Hi {{ unfinished")).toBe("{{");
    expect(normalizeNameFallback("  dear   customer ")).toBe("dear customer");
    expect(normalizeNameFallback("")).toBeNull();
    expect(normalizeNameFallback("x".repeat(41))).toBeNull();
    expect(normalizeNameFallback("{{display_name}}")).toBeNull();
  });
});

describe("message personalisation (API + queue)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stageId: string;
  const deviceToken = "dev-token-personal-123456";
  const deviceId = "dev_01J000000000000000000PRS1";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "US" });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    const now = Date.now();
    await db.prepare(
      "INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'Device 1', ?, ?, ?, 1)"
    ).run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });

  afterEach(async () => {
    await app.close();
  });

  async function sequence(steps: { delaySeconds: number; body: string }[]) {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: `S${Math.random()}` } })).json();
    const put = await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps } });
    expect(put.statusCode).toBe(200);
    return seq.id as string;
  }

  async function enroll(seqId: string, leadId: string) {
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sequences/${seqId}/enrollments`,
      headers: { ...headers, "Idempotency-Key": `enr-${leadId}-${seqId}` },
      payload: { leadId },
    });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }

  async function importNameless(phone: string): Promise<string> {
    const r = await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { rows: [{ phone }] } });
    expect(r.json().created).toBe(1);
    const row = (await db.prepare(
      "SELECT l.id, l.display_name, l.name_is_placeholder FROM lead l JOIN phone_identity p ON p.lead_id = l.id WHERE p.e164 = ?"
    ).get(phone)) as { id: string; display_name: string; name_is_placeholder: number };
    expect(row.name_is_placeholder).toBe(1);
    expect(row.display_name).toBe(phone);
    return row.id;
  }

  it("drip to an imported lead without a name says 'Hi there', on step 0 and on later steps", async () => {
    const leadId = await importNameless("+12125550111");
    const seqId = await sequence([
      { delaySeconds: 0, body: "Hi {{display_name}}, your Vitamin C serum cart is waiting" },
      { delaySeconds: 60, body: "{{first_name}}, last day for 10% off" },
    ]);
    const enrId = await enroll(seqId, leadId);
    const claim = await claimNext(db, deviceId, Date.now());
    expect(claim.item?.body).toBe("Hi there, your Vitamin C serum cart is waiting");

    // The owner changes the greeting before step 1 is created.
    const put = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { nameFallback: "ji" } });
    expect(put.statusCode).toBe(200);
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${claim.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: claim.item!.claimToken, toJid: "12125550111@c.us", waMessageId: "true_12125550111@c.us_3EBPERS0001" },
    });
    expect(ack.statusCode).toBe(200);
    const step1 = (await db.prepare("SELECT body FROM outbound_queue WHERE enrollment_id = ? AND status = 'queued'").get(enrId)) as { body: string };
    expect(step1.body).toBe("ji, last day for 10% off");
  });

  it("named leads keep their name; first_name uses the first word", async () => {
    const leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Priya Sharma", phoneE164: "+12125550122", stageId } })).json().id;
    const seqId = await sequence([{ delaySeconds: 0, body: "Hi {{first_name}} ({{display_name}})" }]);
    await enroll(seqId, leadId);
    const row = (await db.prepare("SELECT body FROM outbound_queue WHERE lead_id = ?").get(leadId)) as { body: string };
    expect(row.body).toBe("Hi Priya (Priya Sharma)");
  });

  it("hidden-number WhatsApp contacts are greeted with the fallback, not the label", async () => {
    const lid = "123456789012345";
    // senderJid carrying the @lid id (N6) must not turn the lid digits into a phone number.
    const inbound = await app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: `false_${lid}@lid_PERS1`, chatJid: `${lid}@lid`, senderJid: `${lid}@lid`, senderLid: `${lid}@lid`,
        senderPhoneUser: null, fromMe: false, body: "price?", waTimestamp: new Date().toISOString(), chatKind: "direct",
        fromJid: `${lid}@lid`, toJid: "operator@c.us",
      },
    });
    expect(inbound.statusCode).toBeLessThan(300);
    const lead = (await db.prepare("SELECT l.id, l.display_name FROM lead l JOIN phone_identity p ON p.lead_id = l.id WHERE p.wa_lid = ?").get(`${lid}@lid`)) as { id: string; display_name: string };
    expect(lead.display_name).toBe("WhatsApp contact (hidden number …2345)");
    const phone = (await db.prepare("SELECT e164, wa_jid FROM phone_identity WHERE lead_id = ?").get(lead.id)) as { e164: string | null; wa_jid: string | null };
    expect(phone).toEqual({ e164: null, wa_jid: null });
    await db.prepare("UPDATE desk_policy SET stop_sequence_on_reply = 0 WHERE id = 1").run();
    const seqId = await sequence([{ delaySeconds: 0, body: "Hi {{display_name}}! Here is our price list" }]);
    await enroll(seqId, lead.id);
    const row = (await db.prepare("SELECT body FROM outbound_queue WHERE lead_id = ? AND kind = 'sequence'").get(lead.id)) as { body: string };
    expect(row.body).toBe("Hi there! Here is our price list");
  });

  it("manual send and scheduled messages fill tokens (quick replies no longer go out as {{display_name}})", async () => {
    const leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Neha Gupta", phoneE164: "+12125550133", stageId } })).json().id;
    const qr = await app.inject({ method: "POST", url: "/api/v1/quick-replies", headers, payload: { title: "Order", body: "Hi {{first_name}}, your order is packed" } });
    expect(qr.statusCode).toBe(201);

    const send = await app.inject({
      method: "POST", url: `/api/v1/leads/${leadId}/send`, headers: { ...headers, "Idempotency-Key": "pers-send-1" },
      payload: { body: qr.json().body },
    });
    expect(send.statusCode).toBe(201);
    const sent = (await db.prepare("SELECT body FROM outbound_queue WHERE id = ?").get(send.json().outboundId)) as { body: string };
    expect(sent.body).toBe("Hi Neha, your order is packed");

    const bad = await app.inject({
      method: "POST", url: `/api/v1/leads/${leadId}/send`, headers: { ...headers, "Idempotency-Key": "pers-send-2" },
      payload: { body: "Hi {{name}}" },
    });
    expect(bad.statusCode).toBe(400);

    const sch = await app.inject({
      method: "POST", url: "/api/v1/scheduled-messages", headers: { ...headers, "Idempotency-Key": "pers-sch-1" },
      payload: { leadId, body: "Reminder {{display_name}}: COD order arrives today", dueAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    expect(sch.statusCode).toBe(201);
    const schRow = (await db.prepare("SELECT body FROM outbound_queue WHERE id = ?").get(sch.json().outboundId)) as { body: string };
    expect(schRow.body).toBe("Reminder Neha Gupta: COD order arrives today");
    const listed = (await app.inject({ method: "GET", url: "/api/v1/scheduled-messages", headers })).json().items[0];
    expect(listed.body).toBe("Reminder Neha Gupta: COD order arrives today");
  });

  it("desk policy exposes and validates nameFallback", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/desk-policy", headers })).json().nameFallback).toBe("there");
    const ok = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { nameFallback: "  dear  customer " } });
    expect(ok.json().nameFallback).toBe("dear customer");
    for (const v of ["", "x".repeat(41), "{{display_name}}", 5]) {
      const r = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { nameFallback: v } });
      expect(r.statusCode, String(v)).toBe(400);
    }
    // Other policy saves do not reset it.
    await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { dailyManualCap: 50 } });
    expect((await app.inject({ method: "GET", url: "/api/v1/desk-policy", headers })).json().nameFallback).toBe("dear customer");
  });

  it("sequence steps and quick replies accept {{first_name}} and reject unknown tokens", async () => {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "T" } })).json();
    const bad = await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps: [{ delaySeconds: 0, body: "Hi {{city}}" }] } });
    expect(bad.statusCode).toBe(400);
    const qrBad = await app.inject({ method: "POST", url: "/api/v1/quick-replies", headers, payload: { title: "x", body: "Hi {{city}}" } });
    expect(qrBad.statusCode).toBe(400);
    const qrOk = await app.inject({ method: "POST", url: "/api/v1/quick-replies", headers, payload: { title: "y", body: "Hi {{first_name}} {{display_name}}" } });
    expect(qrOk.statusCode).toBe(201);
  });

  it("single-lead archive records stop_reason 'archived' like bulk archive (minor open bug)", async () => {
    const leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Ravi", phoneE164: "+12125550144", stageId } })).json().id;
    const seqId = await sequence([{ delaySeconds: 0, body: "Hi {{first_name}}" }]);
    const enrId = await enroll(seqId, leadId);
    const r = await app.inject({ method: "POST", url: `/api/v1/leads/${leadId}/archive`, headers, payload: {} });
    expect(r.statusCode).toBe(200);
    expect(await db.prepare("SELECT status, stop_reason FROM sequence_enrollment WHERE id = ?").get(enrId)).toEqual({ status: "cancelled", stop_reason: "archived" });
    expect(await db.prepare("SELECT status, last_error FROM outbound_queue WHERE enrollment_id = ?").get(enrId)).toEqual({ status: "cancelled", last_error: "archived" });
  });
});
