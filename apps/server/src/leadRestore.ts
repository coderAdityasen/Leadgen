/**
 * R1 (2026-12-08 complaint, fitness studio): an archived lead could never come back.
 *
 *  * There was no way to un-archive: no route, no button (the Archive button just disappears).
 *  * When an archived lead messaged again, the message was stored on the archived lead, which the
 *    board hides, and the AI skipped it ("archived"): nobody saw the enquiry.
 *  * Adding the number again was refused (409 "already exists"), and import reported a duplicate.
 *
 * Now:
 *  * `restoreLead` un-archives one lead (route POST /leads/:id/restore and bulk action "restore").
 *  * `reopenArchivedOnMessage`: a real customer message (not a STOP, not a backfilled message
 *    from before the archive) brings the lead back onto the board in its old stage and puts it in
 *    today's call list (follow-up due now, note quoting the message) so the team sees it.
 *    Leads that are do-not-message (opted out, blocked) and merged-away duplicates stay archived.
 *  Sequences stopped by the archive are not restarted; re-enroll by hand if wanted.
 */
import type { Db } from "./db.js";
import { FOLLOW_UP_NOTE_MAX } from "./followUp.js";

export type RestoreResult = "restored" | "not_archived" | "merged" | "not_found";

export async function restoreLead(db: Db, leadId: string, now: number): Promise<RestoreResult> {
  const row = (await db.prepare("SELECT archived_at, merged_into FROM lead WHERE id = ?").get(leadId)) as
    | { archived_at: number | null; merged_into: string | null }
    | undefined;
  if (!row) return "not_found";
  if (row.merged_into) return "merged";
  if (!row.archived_at) return "not_archived";
  const res = await db
    .prepare("UPDATE lead SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL AND merged_into IS NULL")
    .run(now, leadId);
  return res.changes > 0 ? "restored" : "not_archived";
}

const PREVIEW_MAX = 120;

export function cameBackNote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const preview = flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1)}…` : flat;
  const note = preview ? `Came back after being archived: "${preview}"` : "Came back after being archived";
  return note.slice(0, FOLLOW_UP_NOTE_MAX);
}

/**
 * A customer wrote to an archived lead. Returns true when the lead was put back on the board.
 * Call inside the inbound transaction, after the STOP / opt-in rules ran.
 */
export async function reopenArchivedOnMessage(
  db: Db,
  args: { leadId: string; text: string; waTimestampMs: number; nowMs: number }
): Promise<boolean> {
  const { leadId, text, waTimestampMs, nowMs } = args;
  const res = await db
    .prepare(
      `UPDATE lead SET archived_at = NULL, updated_at = ?
       WHERE id = ? AND archived_at IS NOT NULL AND archived_at < ? AND merged_into IS NULL AND do_not_message = 0`
    )
    .run(nowMs, leadId, waTimestampMs);
  if (res.changes === 0) return false;
  // Today's call list: due now unless an earlier follow-up is already set (that one is kept).
  await db
    .prepare(
      `UPDATE lead SET follow_up_at = ?, follow_up_note = ?
       WHERE id = ? AND (follow_up_at IS NULL OR follow_up_at > ?)`
    )
    .run(nowMs, cameBackNote(text), leadId, nowMs);
  return true;
}
