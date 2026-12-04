/**
 * Merge two leads that are the same person (grok/bug-fixing N3).
 *
 * Typical case: a customer first wrote with a hidden number (@lid lead "WhatsApp contact (hidden
 * number …1234)") and is also on the board as a phone lead (imported / typed by the team).
 * When WhatsApp later reveals the phone, inbound flags the hidden-number lead with
 * `possible_duplicate_of`; the owner presses Merge.
 *
 * `mergeLeads(db, keepId, otherId)` moves everything of `other` into `keep` in one transaction:
 *   * phone identities: folded into keep's primary row when they do not conflict (so one row
 *     carries lid + jid + E.164), otherwise moved as secondary numbers;
 *   * messages, outbound queue, scheduled messages, sequence history, tags;
 *   * only one active sequence may survive: keep's, else other's; the loser is cancelled
 *     (`stop_reason = 'merged'`) with its queued rows;
 *   * empty fields of keep are filled from other; notes are appended; a placeholder name is
 *     replaced by a real one; Do Not Message is sticky (if either opted out, the merged lead is);
 *     last inbound / outbound take the later time;
 *   * other is archived with `merged_into = keep` (kept for audit, hidden from the board), and
 *     duplicate flags pointing at either lead are cleared or re-pointed.
 */
import type { Db } from "./db.js";

export type MergeResult =
  | { ok: true; keepId: string; mergedId: string; movedPhones: number; foldedPhones: number; movedMessages: number; cancelledEnrollment: string | null }
  | { ok: false; status: number; code: string; message: string };

interface LeadRow {
  follow_up_at: number | null;
  follow_up_note: string | null;
  id: string;
  display_name: string;
  notes: string;
  email: string | null;
  company: string | null;
  source: string | null;
  campaign: string | null;
  wa_contact_name: string | null;
  name_is_placeholder: number;
  do_not_message: number;
  do_not_message_reason: string | null;
  do_not_message_at: number | null;
  archived_at: number | null;
  merged_into: string | null;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
}

interface PhoneRow {
  id: string;
  lead_id: string;
  e164: string | null;
  wa_jid: string | null;
  wa_lid: string | null;
  is_primary: number;
}

const compatible = (a: string | null, b: string | null) => a === null || b === null || a === b;
const maxOrNull = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

export async function mergeLeads(db: Db, keepId: string, otherId: string, now = Date.now()): Promise<MergeResult> {
  if (!keepId || !otherId || keepId === otherId) {
    return { ok: false, status: 400, code: "validation", message: "Pick two different leads to merge." };
  }
  return db.transaction(async () => {
    const keep = (await db.prepare("SELECT * FROM lead WHERE id = ?").get(keepId)) as LeadRow | undefined;
    const other = (await db.prepare("SELECT * FROM lead WHERE id = ?").get(otherId)) as LeadRow | undefined;
    if (!keep || !other) return { ok: false as const, status: 404, code: "not_found", message: "Lead not found." };
    if (keep.merged_into || other.merged_into) {
      return { ok: false as const, status: 409, code: "already_merged", message: "One of these leads was already merged." };
    }

    // --- phone identities ---
    let primary = (await db.prepare("SELECT * FROM phone_identity WHERE lead_id = ? AND is_primary = 1").get(keepId)) as PhoneRow | undefined;
    const otherPhones = (await db.prepare("SELECT * FROM phone_identity WHERE lead_id = ? ORDER BY is_primary DESC, created_at ASC").all(otherId)) as PhoneRow[];
    let movedPhones = 0;
    let foldedPhones = 0;
    for (const o of otherPhones) {
      if (primary && compatible(primary.e164, o.e164) && compatible(primary.wa_jid, o.wa_jid) && compatible(primary.wa_lid, o.wa_lid)) {
        // Same number seen two ways: one row with every id. Delete first (unique indexes).
        await db.prepare("UPDATE outbound_queue SET phone_id = ? WHERE phone_id = ?").run(primary.id, o.id);
        await db.prepare("DELETE FROM phone_identity WHERE id = ?").run(o.id);
        const merged = {
          e164: primary.e164 ?? o.e164,
          wa_jid: primary.wa_jid ?? o.wa_jid,
          wa_lid: primary.wa_lid ?? o.wa_lid,
        };
        await db.prepare("UPDATE phone_identity SET e164 = ?, wa_jid = ?, wa_lid = ? WHERE id = ?").run(merged.e164, merged.wa_jid, merged.wa_lid, primary.id);
        primary = { ...primary, ...merged };
        foldedPhones++;
      } else {
        const makePrimary = primary ? 0 : 1;
        await db.prepare("UPDATE phone_identity SET lead_id = ?, is_primary = ? WHERE id = ?").run(keepId, makePrimary, o.id);
        if (!primary) primary = { ...o, lead_id: keepId, is_primary: 1 };
        movedPhones++;
      }
    }

    // --- sequences: at most one active enrollment per lead ---
    const keepActive = (await db.prepare("SELECT id FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'").get(keepId)) as { id: string } | undefined;
    const otherActive = (await db.prepare("SELECT id FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'").get(otherId)) as { id: string } | undefined;
    let cancelledEnrollment: string | null = null;
    if (keepActive && otherActive) {
      cancelledEnrollment = otherActive.id;
      await db.prepare("UPDATE sequence_enrollment SET status = 'cancelled', stopped_at = ?, stop_reason = 'merged' WHERE id = ?").run(now, otherActive.id);
      await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = 'merged' WHERE enrollment_id = ? AND status IN ('queued', 'needs_approval')").run(otherActive.id);
    }
    await db.prepare("UPDATE sequence_enrollment SET lead_id = ? WHERE lead_id = ?").run(keepId, otherId);
    // Automation: "once per lead" must hold for the merged person; the merged lead's pending
    // events are dropped (merge is never a new lead).
    await db.prepare("UPDATE automation_run SET lead_id = ? WHERE lead_id = ?").run(keepId, otherId);
    await db.prepare("DELETE FROM automation_event WHERE lead_id = ? AND status = 'pending'").run(otherId);

    // --- history and queue ---
    const moved = await db.prepare("UPDATE message_log SET lead_id = ? WHERE lead_id = ?").run(keepId, otherId);
    await db.prepare("UPDATE outbound_queue SET lead_id = ? WHERE lead_id = ?").run(keepId, otherId);
    await db.prepare("UPDATE scheduled_message SET lead_id = ? WHERE lead_id = ?").run(keepId, otherId);

    // --- tags ---
    await db.prepare("INSERT OR IGNORE INTO lead_tag (lead_id, tag, created_at) SELECT ?, tag, created_at FROM lead_tag WHERE lead_id = ?").run(keepId, otherId);
    await db.prepare("DELETE FROM lead_tag WHERE lead_id = ?").run(otherId);

    // --- fields ---
    const keepNamed = !keep.name_is_placeholder;
    const otherNamed = !other.name_is_placeholder;
    const takeOtherName = !keepNamed && otherNamed;
    const notes = [keep.notes, other.notes && other.notes !== keep.notes ? `[merged from ${other.display_name}] ${other.notes}` : ""]
      .filter((n) => n && n.trim())
      .join("\n");
    const fu = other.follow_up_at != null && (keep.follow_up_at == null || other.follow_up_at < keep.follow_up_at)
      ? { at: other.follow_up_at, note: other.follow_up_note ?? null }
      : { at: keep.follow_up_at ?? null, note: keep.follow_up_note ?? null };
    const dnm = keep.do_not_message || other.do_not_message ? 1 : 0;
    const dnmFrom = keep.do_not_message ? keep : other.do_not_message ? other : null;
    await db.prepare(`
      UPDATE lead SET
        display_name = ?, name_is_placeholder = ?, notes = ?,
        email = ?, company = ?, source = ?, campaign = ?, wa_contact_name = ?,
        do_not_message = ?, do_not_message_reason = ?, do_not_message_at = ?,
        last_inbound_at = ?, last_outbound_at = ?,
        follow_up_at = ?, follow_up_note = ?,
        possible_duplicate_of = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      takeOtherName ? other.display_name : keep.display_name,
      takeOtherName ? 0 : keep.name_is_placeholder,
      notes.slice(0, 10000),
      keep.email ?? other.email,
      keep.company ?? other.company,
      keep.source ?? other.source,
      keep.campaign ?? other.campaign,
      keep.wa_contact_name ?? other.wa_contact_name,
      dnm,
      dnmFrom ? dnmFrom.do_not_message_reason : null,
      dnmFrom ? dnmFrom.do_not_message_at : null,
      maxOrNull(keep.last_inbound_at, other.last_inbound_at),
      maxOrNull(keep.last_outbound_at, other.last_outbound_at),
      // Follow-up: the earlier of the two, so a promised call is never lost in the merge.
      fu.at,
      fu.note,
      now,
      keepId
    );
    // DND is sticky: nothing queued may go out after the merge.
    if (dnm) {
      await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = 'do_not_message' WHERE lead_id = ? AND status IN ('queued', 'needs_approval')").run(keepId);
      await db.prepare("UPDATE sequence_enrollment SET status = 'stopped', stopped_at = ?, stop_reason = 'do_not_message' WHERE lead_id = ? AND status = 'active'").run(now, keepId);
    }

    await db.prepare("UPDATE lead SET archived_at = COALESCE(archived_at, ?), merged_into = ?, possible_duplicate_of = NULL, updated_at = ? WHERE id = ?").run(now, keepId, now, otherId);
    await db.prepare("UPDATE lead SET possible_duplicate_of = ? WHERE possible_duplicate_of = ? AND id != ?").run(keepId, otherId, keepId);
    await db.prepare("UPDATE lead SET possible_duplicate_of = NULL WHERE possible_duplicate_of = ? AND id = ?").run(keepId, keepId);

    return {
      ok: true as const,
      keepId,
      mergedId: otherId,
      movedPhones,
      foldedPhones,
      movedMessages: Number((moved as { changes?: number }).changes ?? 0),
      cancelledEnrollment,
    };
  });
}
