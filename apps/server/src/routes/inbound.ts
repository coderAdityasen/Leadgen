import type { FastifyPluginAsync } from "fastify";
import { displayMessageBody, generateUlid, sanitizeMessageBody, type InboundWire } from "@leaddesk/shared";
import type { Db } from "../db.js";
import { requireExtensionDevice } from "../auth.js";
import { quietHoursCover, type DeskPolicy } from "../policy.js";
import { applyInboundRules, type InboundRuleOutcome } from "../optOut.js";
import { emitAutomationEvent, onCustomerMessage, scheduleDrain } from "../automation.js";
import { defaultInboundSource, placeholderName } from "../crm.js";
import { reopenArchivedOnMessage } from "../leadRestore.js";
import {
  type AiSettingsRow,
  decryptApiKey,
  buildUserPrompt,
  completeReply,
} from "../ai.js";
import { creditStatus, effectiveAi, recordAiUsage, type EffectiveAi } from "../aiCredits.js";
import { currentAccountId } from "../tenancy.js";

const DIRECT_SUFFIXES = ["@c.us", "@s.whatsapp.net", "@lid"];
const isDirectWid = (wid: string) => DIRECT_SUFFIXES.some((suffix) => wid.endsWith(suffix));
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const optStr = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** Messages older than this (vs server time) are still stored but never answered by the AI. */
export const LIVE_WINDOW_MS = 120_000;
/** Late messages (startup buffer, unread backfill) are accepted up to this age. */
export function backfillMaxAgeMs(): number {
  const raw = Number(process.env["LEAD_DESK_INBOUND_BACKFILL_MAX_AGE_SECONDS"]);
  return Number.isFinite(raw) && raw >= 120 ? raw * 1000 : 7 * 24 * 3600_000;
}

/** A WhatsApp push name / contact name, cleaned. Phone-number-looking names are ignored. */
export function cleanContactName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!t) return null;
  if (/^[+\d\s().-]+$/.test(t)) return null; // just a number: not a name
  if (t.includes("@")) return null; // a jid/lid, not a name
  return t;
}


/** Our own send seen again within this window (same lead, same text) is an echo, not a reply. */
export const ECHO_WINDOW_MS = 10 * 60_000;

const normalizeForEcho = (t: string) => t.replace(/\s+/g, " ").trim();

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  const text = `${String(e?.code ?? "")} ${String(e?.message ?? "")}`;
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(text);
}

export interface OutboundEcho {
  id: string;
  status: string;
  body: string;
  match: "wa_id" | "body";
}

/**
 * N17: is this "incoming" WhatsApp message really one of our own sends coming back?
 * Matches a queue row of the same lead by WhatsApp id (exact, or the same message key under
 * the other true_/false_ prefix), or by the same text sent / being sent in the last 10 minutes.
 */
export async function findOutboundEcho(
  db: Db,
  input: { leadId: string; waMessageId: string; body: string; waTimestampMs: number; nowMs: number }
): Promise<OutboundEcho | null> {
  const byId = await db.prepare(
    "SELECT id, status, body FROM outbound_queue WHERE wa_message_id = ? AND lead_id = ? LIMIT 1"
  ).get(input.waMessageId, input.leadId) as { id: string; status: string; body: string } | undefined;
  if (byId) return { ...byId, match: "wa_id" };
  const key = /^(?:true|false)_[^_]+_(.{8,})$/.exec(input.waMessageId)?.[1];
  if (key) {
    const suffix = `_${key}`;
    const byKey = await db.prepare(`
      SELECT id, status, body FROM outbound_queue
      WHERE lead_id = ? AND wa_message_id IS NOT NULL AND substr(wa_message_id, -?) = ?
      LIMIT 1
    `).get(input.leadId, suffix.length, suffix) as { id: string; status: string; body: string } | undefined;
    if (byKey) return { ...byKey, match: "wa_id" };
  }
  const text = normalizeForEcho(input.body);
  if (!text) return null;
  const since = Math.min(input.waTimestampMs, input.nowMs) - ECHO_WINDOW_MS;
  const recent = await db.prepare(`
    SELECT id, status, body FROM outbound_queue
    WHERE lead_id = ? AND status IN ('claimed', 'sent', 'needs_review')
      AND COALESCE(sent_at, claimed_at, created_at) >= ?
    ORDER BY COALESCE(sent_at, claimed_at, created_at) DESC
    LIMIT 25
  `).all(input.leadId, since) as Array<{ id: string; status: string; body: string }>;
  const hit = recent.find((r) => normalizeForEcho(r.body) === text);
  return hit ? { ...hit, match: "body" } : null;
}

// Rate limit: 120 per minute per device
const deviceRateLimits = new Map<string, number[]>();

function checkRateLimit(deviceId: string, now: number): boolean {
  const windowStart = now - 60_000;
  let timestamps = deviceRateLimits.get(deviceId);
  if (!timestamps) {
    timestamps = [];
    deviceRateLimits.set(deviceId, timestamps);
  }
  timestamps = timestamps.filter((t) => t > windowStart);
  if (timestamps.length >= 120) {
    deviceRateLimits.set(deviceId, timestamps);
    return false;
  }
  timestamps.push(now);
  deviceRateLimits.set(deviceId, timestamps);
  return true;
}

export const inboundRoutes: FastifyPluginAsync = async (app) => {
  /** False when this desk runs on the platform AI key and its monthly credits are used up. */
  async function aiCreditsLeft(desk: AiSettingsRow | undefined, tz: string): Promise<boolean> {
    if (desk?.api_key_ciphertext && desk.api_key_nonce) return true; // the desk's own key
    const credits = await creditStatus(app.control, currentAccountId(), tz);
    return credits.unlimited || (credits.remaining ?? 0) > 0;
  }

  // POST /extension/inbound
  app.post("/extension/inbound", async (request, reply) => {
    const device = await requireExtensionDevice(request, reply);
    const now = Date.now();

    if (!checkRateLimit(device.id, now)) {
      return reply.code(429).send({
        error: { code: "rate_limited", message: "Rate limit exceeded (120/min).", details: {} },
      });
    }

    const body = (request.body ?? {}) as Partial<InboundWire>;

    if (
      !isStr(body.waMessageId) ||
      !isStr(body.chatJid) ||
      !isStr(body.fromJid) ||
      !isStr(body.toJid) ||
      !isStr(body.waTimestamp) ||
      !isStr(body.chatKind) ||
      (body.body !== undefined && body.body !== null && typeof body.body !== "string")
    ) {
      return reply.code(400).send({
        error: {
          code: "validation",
          message: "waMessageId, chatJid, fromJid, toJid, waTimestamp, and chatKind are required.",
          details: {},
        },
      });
    }

    // chatKind check: non-direct returns 200 stored: false, reason: "not_direct".
    // Don't trust the client label alone: the chat jid itself must be a 1:1 address, so a
    // group (@g.us), broadcast or newsletter can never reach the AI path.
    if (body.chatKind !== "direct" || !isDirectWid(body.chatJid)) {
      return reply.code(200).send({
        stored: false,
        reason: "not_direct",
      });
    }

    const waTimestampMs = new Date(body.waTimestamp).getTime();
    if (isNaN(waTimestampMs)) {
      return reply.code(400).send({
        error: { code: "validation", message: "Invalid waTimestamp.", details: {} },
      });
    }

    // Future-dated messages are rejected. Old ones are kept (a STOP sent while the laptop was
    // closed must still opt the lead out) up to the backfill window, but are never AI-answered.
    if (waTimestampMs - now > LIVE_WINDOW_MS || now - waTimestampMs > backfillMaxAgeMs()) {
      return reply.code(200).send({
        stored: false,
        reason: "stale",
      });
    }
    const isLate = now - waTimestampMs > LIVE_WINDOW_MS;
    const contactName = cleanContactName((body as { contactName?: unknown }).contactName);

    // N16: a base64 photo thumbnail (or any base64 file) is stored as "📷 Photo", never as
    // text; anything over 4096 characters is clamped instead of being refused and lost.
    const rawMediaType = (body as { mediaType?: unknown }).mediaType;
    const sanitized = sanitizeMessageBody(
      body.body ?? "",
      typeof rawMediaType === "string" && /^[a-z_]{1,32}$/.test(rawMediaType) ? rawMediaType : null
    );
    const textBody = sanitized.body;
    const mediaType = sanitized.mediaType;
    if (!textBody) {
      return reply.code(200).send({ stored: false, reason: "empty_body" });
    }

    const db = app.db;

    // Deduplication check on wa_message_id
    const existing = await db
      .prepare("SELECT * FROM message_log WHERE wa_message_id = ?")
      .get(body.waMessageId) as any;

    if (existing) {
      return reply.code(200).send({
        stored: true,
        duplicate: true,
        messageId: existing.id,
        leadId: existing.lead_id,
        aiState: existing.ai_state,
        aiReason: existing.ai_reason,
        outboundId: existing.outbound_id,
      });
    }

    // N17: older extensions sent fromMe:false for our own messages (msg.fromMe was undefined);
    // WhatsApp's own id still starts with "true_" for anything this account sent.
    const fromMe = Boolean(body.fromMe) || body.waMessageId.startsWith("true_");

    // Identify contact information for lead resolution:
    let contactLid: string | null = null;
    let contactJid: string | null = null;
    let contactPhoneUser: string | null = null;

    const senderLid = optStr(body.senderLid);
    const senderJid = optStr(body.senderJid);
    const senderPhoneUser = optStr(body.senderPhoneUser);

    if (fromMe) {
      const recipientWid = isDirectWid(body.toJid) ? body.toJid : body.chatJid;
      if (recipientWid.endsWith("@lid")) {
        contactLid = recipientWid;
      } else if (recipientWid.endsWith("@c.us") || recipientWid.endsWith("@s.whatsapp.net")) {
        contactJid = recipientWid;
        contactPhoneUser = recipientWid.replace(/@.*$/, "");
      }
    } else {
      // A sender id ending in @lid is a hidden-number id, never a phone (N6): its digits must
      // not become an E.164.
      const senderIsLid = Boolean(senderJid && senderJid.endsWith("@lid"));
      const senderPhoneJid = senderJid && !senderIsLid ? senderJid : null;
      contactLid = senderLid || (senderIsLid ? senderJid : null) || (body.chatJid.endsWith("@lid") ? body.chatJid : null);
      contactJid =
        senderPhoneJid ||
        (body.chatJid.endsWith("@c.us") || body.chatJid.endsWith("@s.whatsapp.net")
          ? body.chatJid
          : null);
      contactPhoneUser = senderPhoneUser || (contactJid ? contactJid.replace(/@.*$/, "") : null);
    }
    if (contactPhoneUser && !/^\d{5,20}$/.test(contactPhoneUser)) {
      contactPhoneUser = null; // never build an E.164 from a non-numeric user part
    }
    if (!contactLid && !contactJid && !contactPhoneUser) {
      return reply.code(200).send({ stored: false, reason: "unresolvable_contact" });
    }

    // N17: our own send coming back through the page (often flagged fromMe:false) is logged
    // once as the outbound message and never counts as a customer reply. Checked before lead
    // resolution so an echo cannot rename the lead either.
    const knownLeadId = await findLeadIdForContact(db, contactLid, contactJid, contactPhoneUser);
    if (knownLeadId) {
      const echo = await findOutboundEcho(db, {
        leadId: knownLeadId,
        waMessageId: body.waMessageId,
        body: textBody,
        waTimestampMs,
        nowMs: now,
      });
      if (echo) {
        const linked = await db.prepare("SELECT id FROM message_log WHERE outbound_id = ? LIMIT 1").get(echo.id) as
          | { id: string }
          | undefined;
        let messageId = linked?.id ?? null;
        if (!linked) {
          messageId = generateUlid("msg");
          try {
            await db.prepare(`
              INSERT INTO message_log (
                id, lead_id, direction, wa_message_id, body, from_jid, to_jid, from_me,
                wa_timestamp, outbound_id, ai_state, ai_reason, created_at, media_type
              ) VALUES (?, ?, 'outbound', ?, ?, ?, ?, 1, ?, ?, NULL, NULL, ?, ?)
            `).run(
              messageId,
              knownLeadId,
              body.waMessageId,
              echo.body,
              fromMe ? body.fromJid : body.toJid,
              fromMe ? body.toJid : body.fromJid,
              waTimestampMs,
              echo.id,
              now,
              mediaType
            );
          } catch (err) {
            if (!isUniqueViolation(err)) throw err;
            messageId = null;
          }
        }
        request.log.info(
          { leadId: knownLeadId, outboundId: echo.id, match: echo.match, flaggedFromMe: Boolean(body.fromMe) },
          "desk.inbound.outbound_echo"
        );
        return reply.code(200).send({
          stored: Boolean(messageId && !linked),
          duplicate: Boolean(linked),
          echo: true,
          reason: "outbound_echo",
          messageId,
          leadId: knownLeadId,
          aiState: null,
          aiReason: null,
          outboundId: echo.id,
        });
      }
    }

    // Our own manual message to a number that is not in LeadDesk is not an enquiry: do not
    // create a lead for it, log nothing, trigger nothing. Only a message FROM the person
    // (fromMe false) creates a new lead. An existing lead keeps the behaviour below.
    if (fromMe && !knownLeadId) {
      request.log.info({ waMessageId: body.waMessageId }, "desk.inbound.outbound_unknown_contact");
      return reply.code(200).send({ stored: false, reason: "outbound_unknown_contact" });
    }

    // Lead resolution: match by lid, then jid, then E.164; create the lead otherwise.
    // Runs in one transaction so a failed phone insert never leaves a phoneless lead.
    const resolved = await db.transaction(async () => {
      let matchedPhone: any = null;
      if (contactLid) {
        matchedPhone = await db.prepare("SELECT * FROM phone_identity WHERE wa_lid = ?").get(contactLid);
      }
      if (!matchedPhone && contactJid) {
        matchedPhone = await db.prepare("SELECT * FROM phone_identity WHERE wa_jid = ?").get(contactJid);
      }
      if (!matchedPhone && contactPhoneUser) {
        const withPlus = `+${contactPhoneUser}`;
        matchedPhone = await db
          .prepare("SELECT * FROM phone_identity WHERE e164 = ? OR e164 = ?")
          .get(withPlus, contactPhoneUser);
      }

      if (matchedPhone) {
        // Hidden-number (@lid) contacts: learn the phone number once WhatsApp reveals it.
        if (contactPhoneUser && !matchedPhone.e164) {
          const e164 = `+${contactPhoneUser}`;
          await db.prepare(`
            UPDATE phone_identity SET e164 = ?
            WHERE id = ? AND NOT EXISTS (SELECT 1 FROM phone_identity WHERE e164 = ? OR e164 = ?)
          `).run(e164, matchedPhone.id, e164, contactPhoneUser);
        }
        // N3: the same person is already on the board as another lead (their phone / jid row
        // belongs to a different lead). Flag it so the team can merge; never auto-merge.
        if ((contactPhoneUser && !matchedPhone.e164) || (contactJid && !matchedPhone.wa_jid)) {
          const owner = await db.prepare(`
            SELECT p.lead_id FROM phone_identity p JOIN lead l ON l.id = p.lead_id
            WHERE p.lead_id != ? AND l.merged_into IS NULL AND (p.e164 = ? OR p.e164 = ? OR p.wa_jid = ?)
            LIMIT 1
          `).get(
            matchedPhone.lead_id,
            contactPhoneUser ? `+${contactPhoneUser}` : null,
            contactPhoneUser,
            contactJid
          ) as { lead_id: string } | undefined;
          if (owner) {
            await db.prepare("UPDATE lead SET possible_duplicate_of = ? WHERE id = ? AND possible_duplicate_of IS NULL")
              .run(owner.lead_id, matchedPhone.lead_id);
          }
        }
        // Fill a missing identity only when no other phone row already owns it; the unique
        // indexes would otherwise throw and every later message from this contact would 500.
        if (contactLid && !matchedPhone.wa_lid) {
          await db.prepare(`
            UPDATE phone_identity SET wa_lid = ?
            WHERE id = ? AND NOT EXISTS (SELECT 1 FROM phone_identity WHERE wa_lid = ?)
          `).run(contactLid, matchedPhone.id, contactLid);
        }
        if (contactJid && !matchedPhone.wa_jid) {
          await db.prepare(`
            UPDATE phone_identity SET wa_jid = ?
            WHERE id = ? AND NOT EXISTS (SELECT 1 FROM phone_identity WHERE wa_jid = ?)
          `).run(contactJid, matchedPhone.id, contactJid);
        }
        if (contactName) {
          // Remember the WhatsApp name; replace the display name only while it is a placeholder.
          await db.prepare(`
            UPDATE lead SET
              wa_contact_name = ?,
              display_name = CASE WHEN name_is_placeholder = 1 THEN ? ELSE display_name END,
              name_is_placeholder = 0
            WHERE id = ? AND (wa_contact_name IS NULL OR wa_contact_name != ? OR name_is_placeholder = 1)
          `).run(contactName, contactName, matchedPhone.lead_id, contactName);
        }
        return {
          leadId: matchedPhone.lead_id as string,
          leadRow: await db.prepare("SELECT * FROM lead WHERE id = ?").get(matchedPhone.lead_id) as any,
          created: false,
        };
      }

      // Create new lead with ai_enabled: 0
      const newLeadId = generateUlid("led");
      const defaultStage = await db
        .prepare("SELECT id FROM stage ORDER BY position ASC LIMIT 1")
        .get() as { id: string } | undefined;
      const stageId = defaultStage?.id || "stg_default";
      const displayName = contactName ?? placeholderName(contactPhoneUser, contactLid, contactJid);

      const source = await defaultInboundSource(db);
      await db.prepare(`
        INSERT INTO lead (id, display_name, notes, stage_id, ai_enabled, require_approval, automation_paused, do_not_message,
                          wa_contact_name, name_is_placeholder, created_at, updated_at, stage_changed_at, source, created_via)
        VALUES (?, ?, '', ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, 'inbound')
      `).run(newLeadId, displayName, stageId, contactName, contactName ? 0 : 1, now, now, now, source);

      const phoneId = generateUlid("phn");
      const e164 = contactPhoneUser ? `+${contactPhoneUser}` : null;
      await db.prepare(`
        INSERT INTO phone_identity (id, lead_id, e164, wa_jid, wa_lid, is_primary, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(phoneId, newLeadId, e164, contactJid, contactLid, now);

      // A WhatsApp message from someone new: "new lead" rules (e.g. Welcome). Our own (fromMe)
      // message to a new number never gets here: it is ignored above (outbound_unknown_contact).
      if (!fromMe) await emitAutomationEvent(db, { type: "lead_created", leadId: newLeadId, origin: "inbound" }, now);

      return {
        leadId: newLeadId,
        leadRow: await db.prepare("SELECT * FROM lead WHERE id = ?").get(newLeadId) as any,
        created: true,
      };
    });

    const leadId = resolved.leadId;
    let leadRow = resolved.leadRow;

    const msgId = generateUlid("msg");

    // STOP / opt-in keywords and "a reply stops the drip" (customer messages only).
    // N17: the message row and everything it triggers commit together. Before, the rules ran
    // in their own transaction first, so a stop stuck even when the message itself was then
    // refused (duplicate WhatsApp id) — the drip ended on a "reply" that was never stored.
    let ruleOutcome: InboundRuleOutcome = null;
    let restored = false;
    if (!fromMe) {
      // SELECT * (not named columns): a desk_policy column missing on this database must not
      // turn every customer message into a 500 that is never stored (bug N11). Missing keys
      // fall back to the defaults in applyInboundRules.
      const rulePolicy = await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as
        { opt_out_keywords?: string; opt_in_keywords?: string; stop_sequence_on_reply?: number } | undefined;
      let inserted = false;
      try {
        inserted = await db.transaction(async () => {
          const dup = await db.prepare("SELECT id FROM message_log WHERE wa_message_id = ?").get(body.waMessageId);
          if (dup) return false;
          await db.prepare(`
            INSERT INTO message_log (
              id, lead_id, direction, wa_message_id, body, from_jid, to_jid, from_me,
              wa_timestamp, outbound_id, ai_state, ai_reason, created_at, media_type
            ) VALUES (?, ?, 'inbound', ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, ?, ?)
          `).run(msgId, leadId, body.waMessageId, textBody, body.fromJid, body.toJid, waTimestampMs, now, mediaType);
          try {
            ruleOutcome = await applyInboundRules(db, {
              leadId,
              text: textBody,
              waTimestampMs,
              nowMs: now,
              policy: rulePolicy ?? {},
            });
          } catch (err) {
            // Still store the message; the failure is logged so it can be fixed.
            request.log.error({ err, leadId }, "desk.inbound.rules_failed");
          }
          // R1: an archived lead that writes again comes back onto the board (and into today's
          // call list). A STOP keeps it archived; so do do-not-message and merged-away leads.
          if (ruleOutcome !== "opted_out" && resolved.leadRow?.archived_at) {
            restored = await reopenArchivedOnMessage(db, { leadId, text: textBody, waTimestampMs, nowMs: now });
          }
          // Automation: replied_at on the enrollment, close a no-reply wait, lead_replied event.
          // Uses the timestamps from before this message moves last_inbound_at forward.
          // A STOP is not a "reply": it must not fire "replied" rules (e.g. move to Interested /
          // Hot, bug N15). The opt-out already stopped the lead's sequence and cancelled its queue.
          if (!resolved.created && ruleOutcome !== "opted_out") {
            await onCustomerMessage(db, {
              id: leadId,
              last_inbound_at: resolved.leadRow?.last_inbound_at ?? null,
              last_outbound_at: resolved.leadRow?.last_outbound_at ?? null,
            }, waTimestampMs, now);
          }
          return true;
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        inserted = false; // the same WhatsApp message landed in parallel; nothing above committed
      }
      if (!inserted) {
        const existingRow = await db.prepare("SELECT * FROM message_log WHERE wa_message_id = ?").get(body.waMessageId) as any;
        return reply.code(200).send({
          stored: true,
          duplicate: true,
          messageId: existingRow?.id ?? null,
          leadId: existingRow?.lead_id ?? leadId,
          aiState: existingRow?.ai_state ?? null,
          aiReason: existingRow?.ai_reason ?? null,
          outboundId: existingRow?.outbound_id ?? null,
        });
      }
      if (ruleOutcome || restored) {
        leadRow = await db.prepare("SELECT * FROM lead WHERE id = ?").get(leadId) as any;
      }
      if (restored) request.log.info({ leadId }, "desk.inbound.archived_lead_restored");
      scheduleDrain(db);
    }

    // fromMe handling: direction 'outbound', ai_state null, do not call model
    if (fromMe) {
      try {
      await db.prepare(`
        INSERT INTO message_log (
          id, lead_id, direction, wa_message_id, body, from_jid, to_jid, from_me,
          wa_timestamp, outbound_id, ai_state, ai_reason, created_at, media_type
        ) VALUES (?, ?, 'outbound', ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, ?, ?)
      `).run(msgId, leadId, body.waMessageId, textBody, body.fromJid, body.toJid, waTimestampMs, now, mediaType);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // The send ack logged this WhatsApp id at the same moment: one row is enough.
        const existingRow = await db.prepare("SELECT * FROM message_log WHERE wa_message_id = ?").get(body.waMessageId) as any;
        return reply.code(200).send({
          stored: true,
          duplicate: true,
          messageId: existingRow?.id ?? null,
          leadId: existingRow?.lead_id ?? leadId,
          aiState: null,
          aiReason: null,
          outboundId: existingRow?.outbound_id ?? null,
        });
      }

      await db.prepare("UPDATE lead SET last_outbound_at = MAX(COALESCE(last_outbound_at, 0), ?), updated_at = ? WHERE id = ?").run(
        waTimestampMs,
        now,
        leadId
      );

      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: null,
        aiReason: null,
        outboundId: null,
      });
    }

    // Incoming direct message: evaluate decision table before model call
    const aiSettings = await db.prepare("SELECT * FROM ai_settings WHERE id = 1").get() as
      | AiSettingsRow
      | undefined;
    const globalMode = aiSettings?.mode || "off";
    const policy = await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
    const operator = await db.prepare("SELECT timezone FROM operator LIMIT 1").get() as
      | { timezone: string }
      | undefined;
    const tz = operator?.timezone || "UTC";

    let skipReason: string | null = null;

    if (ruleOutcome === "opted_out") {
      skipReason = "opted_out";
    } else if (isLate) {
      skipReason = "stale";
    } else if (globalMode === "off") {
      skipReason = "global_off";
    } else if (leadRow.archived_at) {
      skipReason = "archived";
    } else if (leadRow.do_not_message) {
      skipReason = "do_not_message";
    } else if (leadRow.automation_paused) {
      skipReason = "automation_paused";
    } else if (!leadRow.ai_enabled) {
      skipReason = "lead_opt_out";
    } else if (quietHoursCover(now, policy, tz)) {
      skipReason = "quiet_hours";
    } else if (process.env["LEAD_DESK_AI_ENABLED"] === "false") {
      skipReason = "killed";
    } else if (!(await aiCreditsLeft(aiSettings, tz))) {
      // The plan's AI replies for this month are used up (platform key only).
      skipReason = "ai_credits_exhausted";
    } else {
      // Check hourly AI cap (default 30)
      const hourUtc = new Date(now).toISOString().slice(0, 13);
      const hourlyRow = await db
        .prepare("SELECT count FROM ai_hourly_counter WHERE hour_utc = ?")
        .get(hourUtc) as { count: number } | undefined;
      const hourlyCap = policy.ai_hourly_cap || 30;
      if ((hourlyRow?.count ?? 0) >= hourlyCap) {
        skipReason = "ai_hourly_cap";
      } else {
        // Check daily automated send cap
        const dayLocal = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now));
        const dailyRow = await db
          .prepare("SELECT automated_count FROM daily_counter WHERE day_local = ?")
          .get(dayLocal) as { automated_count: number } | undefined;
        if ((dailyRow?.automated_count ?? 0) >= policy.daily_automated_cap) {
          skipReason = "daily_cap";
        } else {
          // Check same-lead automated gap
          const lastSameLeadRow = await db
            .prepare(`
              SELECT sent_at FROM outbound_queue
              WHERE lead_id = ? AND kind IN ('sequence', 'ai_reply') AND status = 'sent' AND sent_at IS NOT NULL
              ORDER BY sent_at DESC LIMIT 1
            `)
            .get(leadId) as { sent_at: number } | undefined;

          if (
            lastSameLeadRow &&
            now - lastSameLeadRow.sent_at < policy.min_same_lead_gap_seconds * 1000
          ) {
            skipReason = "min_gap";
          }
        }
      }
    }

    // If decision is to skip: store message with ai_state = 'skipped'
    if (skipReason) {
      await db.prepare("UPDATE message_log SET ai_state = 'skipped', ai_reason = ? WHERE id = ?").run(skipReason, msgId);

      await db.prepare("UPDATE lead SET last_inbound_at = MAX(COALESCE(last_inbound_at, 0), ?), updated_at = ? WHERE id = ?").run(
        waTimestampMs,
        now,
        leadId
      );

      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: "skipped",
        aiReason: skipReason,
        outboundId: null,
      });
    }

    // Step 5: Compare-and-set to 'pending' and increment ai_hourly_counter
    const hourUtc = new Date(now).toISOString().slice(0, 13);
    const casSucceeded = await db.transaction(async () => {
      const updateRes = await db
        .prepare("UPDATE message_log SET ai_state = 'pending' WHERE id = ? AND ai_state IS NULL")
        .run(msgId);

      if (updateRes.changes !== 1) {
        return false;
      }

      await db.prepare(`
        INSERT INTO ai_hourly_counter (hour_utc, count)
        VALUES (?, 1)
        ON CONFLICT(hour_utc) DO UPDATE SET count = count + 1
      `).run(hourUtc);

      await db.prepare("UPDATE lead SET last_inbound_at = MAX(COALESCE(last_inbound_at, 0), ?), updated_at = ? WHERE id = ?").run(
        waTimestampMs,
        now,
        leadId
      );

      return true;
    });

    if (!casSucceeded) {
      return reply.code(200).send({
        stored: true,
        duplicate: true,
        messageId: msgId,
        leadId,
        aiState: "pending",
        aiReason: null,
        outboundId: null,
      });
    }

    // Step 6: Build prompt
    const stage = await db.prepare("SELECT name FROM stage WHERE id = ?").get(leadRow.stage_id) as
      | { name: string }
      | undefined;
    // Only the last 12 messages are used by the prompt builder; don't load the whole history.
    const historyMessages = (
      await db
        .prepare(
          "SELECT from_me, body FROM message_log WHERE lead_id = ? AND id != ? ORDER BY created_at DESC, id DESC LIMIT 12"
        )
        .all(leadId, msgId) as Array<{ from_me: number; body: string }>
    ).reverse().map((m) => ({ ...m, body: displayMessageBody(m.body) }));

    const userPrompt = buildUserPrompt({
      leadDisplayName: leadRow.display_name,
      stageName: stage?.name || "New Lead",
      notes: leadRow.notes || "",
      historyMessages,
      triggeringBody: textBody,
    });

    const ai: EffectiveAi = await effectiveAi(app.control, aiSettings);
    if (!ai.ciphertext || !ai.nonce) {
      await db.prepare("UPDATE message_log SET ai_state = 'failed', ai_reason = 'ai_error' WHERE id = ?").run(
        msgId
      );
      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: "failed",
        aiReason: "ai_error",
        outboundId: null,
      });
    }

    let apiKey: string;
    try {
      apiKey = decryptApiKey(ai.ciphertext, ai.nonce);
    } catch {
      await db.prepare("UPDATE message_log SET ai_state = 'failed', ai_reason = 'ai_error' WHERE id = ?").run(
        msgId
      );
      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: "failed",
        aiReason: "ai_error",
        outboundId: null,
      });
    }

    // Step 7: Call model outside transaction
    try {
      const result = await completeReply(
        {
          providerBaseUrl: ai.providerBaseUrl,
          model: ai.model,
          maxCompletionTokens: ai.maxCompletionTokens,
          systemInstructions: aiSettings!.system_instructions,
        },
        apiKey,
        userPrompt,
        leadId
      );
      // The provider answered: one AI reply used (a credit when it ran on the platform's key).
      try {
        await recordAiUsage(app.control, currentAccountId(), tz, ai.source === "platform");
      } catch (err) {
        request.log.error({ err }, "desk.ai.usage_record_failed");
      }

      const draftText = result.text.trim();

      // Step 9 checks
      if (draftText === "LEAD_DESK_NO_REPLY") {
        await db.prepare(
          "UPDATE message_log SET ai_state = 'skipped', ai_reason = 'model_declined' WHERE id = ?"
        ).run(msgId);
        return reply.code(200).send({
          stored: true,
          duplicate: false,
          messageId: msgId,
          leadId,
          aiState: "skipped",
          aiReason: "model_declined",
          outboundId: null,
        });
      }

      if (!draftText || draftText.length > 1000 || draftText.includes("LEAD_DESK_NO_REPLY")) {
        await db.prepare(
          "UPDATE message_log SET ai_state = 'failed', ai_reason = 'empty_draft' WHERE id = ?"
        ).run(msgId);
        return reply.code(200).send({
          stored: true,
          duplicate: false,
          messageId: msgId,
          leadId,
          aiState: "failed",
          aiReason: "empty_draft",
          outboundId: null,
        });
      }

      // Step 8: Usable text -> create outbound_queue row
      const primaryPhone = await db
        .prepare("SELECT * FROM phone_identity WHERE lead_id = ? AND is_primary = 1")
        .get(leadId) as
        | { id: string; e164: string | null; wa_jid: string | null; wa_lid: string | null }
        | undefined;

      const toJid = primaryPhone?.wa_lid || primaryPhone?.wa_jid || null;
      const needsResolve = toJid ? 0 : 1;
      const outboundId = generateUlid("out");

      // The model call can take up to 25s. Re-read the settings and the lead now, so an
      // operator who switched AI off, opted the lead out, archived it, or required approval
      // while the call was running is respected.
      const afterNow = Date.now();
      const freshSettings = await db.prepare("SELECT mode FROM ai_settings WHERE id = 1").get() as
        | { mode: string }
        | undefined;
      const freshLead = await db.prepare("SELECT * FROM lead WHERE id = ?").get(leadId) as any;
      const freshMode = freshSettings?.mode || "off";
      let lateSkip: string | null = null;
      if (freshMode === "off") lateSkip = "global_off";
      else if (process.env["LEAD_DESK_AI_ENABLED"] === "false") lateSkip = "killed";
      else if (!freshLead || freshLead.archived_at) lateSkip = "archived";
      else if (freshLead.do_not_message) lateSkip = "do_not_message";
      else if (freshLead.automation_paused) lateSkip = "automation_paused";
      else if (!freshLead.ai_enabled) lateSkip = "lead_opt_out";

      if (lateSkip) {
        await db.prepare("UPDATE message_log SET ai_state = 'skipped', ai_reason = ? WHERE id = ?").run(lateSkip, msgId);
        return reply.code(200).send({
          stored: true,
          duplicate: false,
          messageId: msgId,
          leadId,
          aiState: "skipped",
          aiReason: lateSkip,
          outboundId: null,
        });
      }

      // Status determination
      let status: "needs_approval" | "queued" = "needs_approval";
      const isAuto = freshMode === "auto" && !freshLead.require_approval;

      if (isAuto) {
        // If quiet hours are active in what would have been the auto path, insert nothing and set ai_state = skipped, ai_reason = quiet_hours
        if (quietHoursCover(afterNow, policy, tz)) {
          await db.prepare(
            "UPDATE message_log SET ai_state = 'skipped', ai_reason = 'quiet_hours' WHERE id = ?"
          ).run(msgId);
          return reply.code(200).send({
            stored: true,
            duplicate: false,
            messageId: msgId,
            leadId,
            aiState: "skipped",
            aiReason: "quiet_hours",
            outboundId: null,
          });
        }
        status = "queued";
      }

      await db.transaction(async () => {
        await db.prepare(`
          INSERT INTO outbound_queue (
            id, lead_id, phone_id, to_e164, to_jid, needs_resolve, body, kind, status,
            earliest_due_at, due_at, inbound_message_id, idempotency_key, allow_during_quiet_hours, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ai_reply', ?, ?, ?, ?, ?, 0, ?)
        `).run(
          outboundId,
          leadId,
          primaryPhone?.id ?? null,
          primaryPhone?.e164 ?? null,
          toJid,
          needsResolve,
          draftText,
          status,
          now,
          now,
          msgId,
          `ai:${msgId}`,
          now
        );

        await db.prepare(
          "UPDATE message_log SET outbound_id = ?, ai_state = 'drafted', ai_reason = NULL WHERE id = ?"
        ).run(outboundId, msgId);
      });

      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: "drafted",
        aiReason: null,
        outboundId,
      });
    } catch (err: any) {
      const isTimeout =
        err.name === "AbortError" ||
        err.name === "TimeoutError" ||
        (err.message && err.message.toLowerCase().includes("timeout"));
      const failReason = isTimeout ? "ai_timeout" : "ai_error";

      await db.prepare("UPDATE message_log SET ai_state = 'failed', ai_reason = ? WHERE id = ?").run(
        failReason,
        msgId
      );

      return reply.code(200).send({
        stored: true,
        duplicate: false,
        messageId: msgId,
        leadId,
        aiState: "failed",
        aiReason: failReason,
        outboundId: null,
      });
    }
  });
};

/** Read-only lookup of an existing lead for this contact (same order as lead resolution). */
async function findLeadIdForContact(
  db: Db,
  contactLid: string | null,
  contactJid: string | null,
  contactPhoneUser: string | null
): Promise<string | null> {
  let row: { lead_id: string } | undefined;
  if (contactLid) row = await db.prepare("SELECT lead_id FROM phone_identity WHERE wa_lid = ?").get(contactLid) as any;
  if (!row && contactJid) row = await db.prepare("SELECT lead_id FROM phone_identity WHERE wa_jid = ?").get(contactJid) as any;
  if (!row && contactPhoneUser) {
    row = await db.prepare("SELECT lead_id FROM phone_identity WHERE e164 = ? OR e164 = ?")
      .get(`+${contactPhoneUser}`, contactPhoneUser) as any;
  }
  return row?.lead_id ?? null;
}
