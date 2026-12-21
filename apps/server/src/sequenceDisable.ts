import type { Db } from "./db.js";

/**
 * DS1: disabling a sequence stops its active enrollments and cancels waiting outbound messages.
 *
 * Turning a sequence off previously disabled only the automation rules referencing it, leaving
 * active enrollments running and queued drip messages going out to customers. Claimed, sent,
 * failed, needs_review, cancelled, and expired rows are left alone so in-flight work and history
 * remain intact; clearing `no_reply_due_at` ensures finished-with-no-reply rules cannot fire later.
 */
export async function stopDisabledSequence(
  db: Db,
  sequenceId: string,
  now: number
): Promise<{ stoppedEnrollments: number; cancelledQueued: number }> {
  const cancelledRes = await db
    .prepare(`
      UPDATE outbound_queue
      SET status = 'cancelled', last_error = 'sequence_disabled'
      WHERE status IN ('queued', 'needs_approval')
        AND enrollment_id IN (SELECT id FROM sequence_enrollment WHERE sequence_id = ?)
    `)
    .run(sequenceId);

  const stoppedRes = await db
    .prepare(`
      UPDATE sequence_enrollment
      SET status = 'stopped', stopped_at = ?, stop_reason = 'sequence_disabled', no_reply_due_at = NULL
      WHERE sequence_id = ? AND status = 'active'
    `)
    .run(now, sequenceId);

  return {
    stoppedEnrollments: (stoppedRes as { changes?: number }).changes ?? 0,
    cancelledQueued: (cancelledRes as { changes?: number }).changes ?? 0,
  };
}
