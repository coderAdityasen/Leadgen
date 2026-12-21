/**
 * RF1: retrying a sequence step that failed.
 *
 * A permanent send failure (not on WhatsApp, invalid recipient, ...) marks the step `failed`
 * and stops its enrollment with `step_failed`. The operator's Retry put the step back in the
 * queue but left the enrollment stopped, so when the retried step was sent the ack found no
 * active enrollment and never queued the next step: the lead silently dropped out of the drip.
 *
 * On retry we now decide whether the stopped enrollment may continue, and reactivate it so the
 * ack advances it as usual. It is never reactivated when:
 *  - the lead replied after the failure (and this sequence / the desk stops on reply);
 *  - the lead is archived or do-not-message (claim would cancel the row anyway);
 *  - the lead was put in another sequence since (one active enrollment per lead).
 * A step whose enrollment ended for another reason (replied, STOP, cancelled, expired, ...) is
 * not retried at all: that drip was ended on purpose.
 */
import type { Db } from "./db.js";
import { effectiveStopOnReply } from "./optOut.js";
import { REPLY_CLOCK_SKEW_MS } from "./automation.js";

export type RetryDecision =
  | { ok: true; reactivateEnrollmentId: string | null; sequenceResumed: boolean }
  | { ok: false; code: string; message: string };

export async function planSequenceRetry(
  db: Db,
  row: { enrollment_id: string | null; lead_id: string | null; kind: string }
): Promise<RetryDecision> {
  if (!row.enrollment_id || row.kind !== "sequence") {
    return { ok: true, reactivateEnrollmentId: null, sequenceResumed: false };
  }
  const enr = (await db
    .prepare("SELECT id, lead_id, sequence_id, status, stop_reason, stopped_at FROM sequence_enrollment WHERE id = ?")
    .get(row.enrollment_id)) as
    | { id: string; lead_id: string; sequence_id: string; status: string; stop_reason: string | null; stopped_at: number | null }
    | undefined;
  if (!enr) {
    return { ok: true, reactivateEnrollmentId: null, sequenceResumed: false };
  }
  const seq = (await db.prepare("SELECT enabled, stop_on_reply FROM sequence WHERE id = ?").get(enr.sequence_id)) as
    | { enabled: number; stop_on_reply: number | null }
    | undefined;
  if (!seq || !seq.enabled) {
    return {
      ok: false,
      code: "sequence_disabled",
      message: "This sequence is turned off, so its failed step is not retried.",
    };
  }
  if (enr.status === "active") {
    return { ok: true, reactivateEnrollmentId: null, sequenceResumed: true };
  }
  if (enr.status !== "stopped" || enr.stop_reason !== "step_failed") {
    return {
      ok: false,
      code: "sequence_ended",
      message: `This sequence already ended for this lead (${enr.stop_reason ?? enr.status}), so its failed step is not sent again.`,
    };
  }

  const lead = (await db
    .prepare("SELECT id, do_not_message, archived_at, last_inbound_at FROM lead WHERE id = ?")
    .get(enr.lead_id)) as
    | { id: string; do_not_message: number; archived_at: number | null; last_inbound_at: number | null }
    | undefined;
  if (!lead || lead.archived_at) {
    return { ok: false, code: "lead_archived", message: "This lead is archived, so its sequence step is not retried." };
  }
  if (lead.do_not_message) {
    return { ok: false, code: "do_not_message", message: "This lead is marked do-not-message, so its sequence step is not retried." };
  }

  const other = (await db
    .prepare("SELECT id FROM sequence_enrollment WHERE lead_id = ? AND status = 'active' AND id <> ? LIMIT 1")
    .get(enr.lead_id, enr.id)) as { id: string } | undefined;
  if (other) return { ok: true, reactivateEnrollmentId: null, sequenceResumed: false };

  const policy = (await db.prepare("SELECT stop_sequence_on_reply FROM desk_policy WHERE id = 1").get()) as
    | { stop_sequence_on_reply?: number | null }
    | undefined;
  const stopsOnReply = effectiveStopOnReply(seq.stop_on_reply, Boolean(policy?.stop_sequence_on_reply ?? 1));
  // While the enrollment was stopped, a reply could not be recorded on it, so look at the lead.
  const repliedAfterFailure =
    lead.last_inbound_at != null && enr.stopped_at != null && lead.last_inbound_at >= enr.stopped_at - REPLY_CLOCK_SKEW_MS;
  if (stopsOnReply && repliedAfterFailure) {
    return { ok: true, reactivateEnrollmentId: null, sequenceResumed: false };
  }
  return { ok: true, reactivateEnrollmentId: enr.id, sequenceResumed: true };
}
