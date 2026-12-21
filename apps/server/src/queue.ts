import type { Db } from "./db.js";
import { generateUlid } from "@leaddesk/shared";
import { sha256, generateToken } from "./auth.js";
import {
  quietHoursCover,
  nextOpenMinute,
  nextOpenAtOrAfter,
  capBlocks,
  gapBlocks,
  msUntilKindGap,
  msUntilLocalMidnight,
  olderThanCatchup,
  type DeskPolicy,
  type OutboundCandidate,
} from "./policy.js";
import { dayOffReason, nextDripOpen } from "./dripDays.js";

export interface OutboundQueueRow {
  id: string;
  lead_id: string | null;
  phone_id: string | null;
  to_e164: string | null;
  to_jid: string | null;
  needs_resolve: number;
  body: string;
  kind: "manual" | "scheduled" | "sequence" | "ai_reply";
  status: "queued" | "claimed" | "sent" | "failed" | "needs_review" | "needs_approval" | "cancelled" | "expired";
  earliest_due_at: number;
  due_at: number;
  claim_token_hash: string | null;
  ack_token_hash: string | null;
  claimed_by_device_id: string | null;
  claimed_at: number | null;
  claim_expires_at: number | null;
  attempt_count: number;
  last_error: string | null;
  wa_message_id: string | null;
  scheduled_message_id: string | null;
  enrollment_id: string | null;
  step_id: string | null;
  inbound_message_id: string | null;
  idempotency_key: string | null;
  allow_during_quiet_hours: number;
  created_at: number;
  sent_at: number | null;
}

/**
 * When the system (not the operator) kills a sequence row — expired by the catch-up limit,
 * cancelled for do-not-message, archived lead — stop its enrollment too. Otherwise the
 * enrollment stays 'active' with nothing queued, and the one-active-enrollment-per-lead
 * index blocks enrolling that lead ever again.
 */
export async function stopEnrollmentForDeadRow(
  db: Db,
  row: { enrollment_id: string | null },
  reason: string,
  nowMs: number
): Promise<void> {
  if (!row.enrollment_id) return;
  await db.prepare(`
    UPDATE sequence_enrollment
    SET status = 'stopped', stopped_at = ?, stop_reason = ?
    WHERE id = ? AND status = 'active'
  `).run(nowMs, reason, row.enrollment_id);
}

/** Claim order by kind: a human's message always goes before automation. */
export const KIND_PRIORITY: Record<OutboundQueueRow["kind"], number> = {
  manual: 0,
  scheduled: 1,
  ai_reply: 2,
  sequence: 3,
};
// claim_priority (set on the first step of a Welcome started by a "new lead" rule) overrides the
// kind's lane; the row stays kind 'sequence', so it still counts toward and rolls with the daily cap.
const KIND_PRIORITY_SQL = `COALESCE(q.claim_priority, CASE q.kind WHEN 'manual' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'ai_reply' THEN 2 ELSE 3 END)`;
/** How many due rows one claim looks at. */
export const CLAIM_CANDIDATE_LIMIT = 50;

export function senderLeaseHeld(
  lease: { device_id: string | null; lease_until: number | null; grace_until: number | null } | undefined,
  deviceId: string,
  nowMs: number
): boolean {
  if (!lease) return false;
  return (
    lease.device_id === deviceId &&
    lease.lease_until != null &&
    lease.lease_until > nowMs &&
    lease.grace_until == null
  );
}

export async function claimNext(db: Db, deviceId: string, nowMs: number) {
  return await db.transaction(async () => {
    const lease = await db.prepare("SELECT * FROM sender_lease WHERE id = 1").get() as
      | { device_id: string | null; lease_until: number | null; grace_until: number | null }
      | undefined;

    if (!senderLeaseHeld(lease, deviceId, nowMs)) {
      return { item: null, reason: "not_sender", retryAfterMs: 10_000 };
    }

    // Expire stale claims: claimed and claim_expires_at < now -> needs_review
    // Clear claim_token_hash so fail/requeue cannot run; keep ack_token_hash so late ack can still succeed.
    await db.prepare(`
      UPDATE outbound_queue
      SET status = 'needs_review', claim_token_hash = NULL, last_error = 'claim_expired'
      WHERE status = 'claimed' AND claim_expires_at < ?
    `).run(nowMs);

    // Sending kill switch
    if (process.env["LEAD_DESK_SENDING_ENABLED"] === "false") {
      return { item: null, reason: "frozen", retryAfterMs: 60_000 };
    }

    const policy = await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
    const operator = await db.prepare("SELECT timezone FROM operator LIMIT 1").get() as { timezone: string } | undefined;
    const timezone = operator?.timezone || "UTC";

    // Counters for today
    const d = new Date(nowMs);
    const dayLocal = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(d); // YYYY-MM-DD
    const counter = (await db.prepare("SELECT * FROM daily_counter WHERE day_local = ?").get(dayLocal) as
      | { automated_count: number; manual_count: number }
      | undefined) ?? { automated_count: 0, manual_count: 0 };

    // Kinds whose daily cap is already used up are left out of the candidate query. Before,
    // the 20 oldest due rows were all capped drip rows and a manual send behind them waited
    // until midnight (bug: "manual send stuck behind capped drip").
    const automatedCapped = counter.automated_count >= policy.daily_automated_cap;
    const manualCapped = counter.manual_count >= policy.daily_manual_cap;
    const allowedKinds = [
      ...(manualCapped ? [] : ["manual", "scheduled"]),
      ...(automatedCapped ? [] : ["ai_reply", "sequence"]),
    ];

    // Rows held back only by today's cap move to tomorrow's first open minute. Before, they
    // kept their old due time and the 6-hour catch-up sweep expired them (and stopped their
    // sequences), so enrolling more leads than the daily cap silently dropped most of them.
    // AI replies are never rolled to another day (same rule as quiet hours): they are cancelled.
    let capHorizon = nowMs;
    if (automatedCapped || manualCapped) {
      const rollKinds = [
        ...(manualCapped ? ["manual", "scheduled"] : []),
        ...(automatedCapped ? ["sequence"] : []),
      ];
      if (rollKinds.length > 0) {
        const tomorrowOpen = nextOpenAtOrAfter(nowMs + msUntilLocalMidnight(nowMs, timezone) + 1000, policy, timezone);
        capHorizon = tomorrowOpen;
        await db.prepare(
          `UPDATE outbound_queue SET due_at = ? WHERE status = 'queued' AND due_at <= ? AND kind IN (${rollKinds.map(() => "?").join(", ")})`
        ).run(tomorrowOpen, nowMs, ...rollKinds);
      }
      if (automatedCapped) {
        await db.prepare(
          "UPDATE outbound_queue SET status = 'cancelled', last_error = 'daily_cap' WHERE status = 'queued' AND due_at <= ? AND kind = 'ai_reply'"
        ).run(nowMs);
      }
    }

    // Candidates: due queued rows, human messages first (manual > scheduled > AI reply > drip),
    // then oldest due. Automated rows of paused leads can never go, so they never take a slot.
    const candidates = allowedKinds.length === 0
      ? []
      : await db
          .prepare(`
            SELECT q.* FROM outbound_queue q
            LEFT JOIN lead l ON l.id = q.lead_id
            WHERE q.status = 'queued' AND q.due_at <= ?
              AND q.kind IN (${allowedKinds.map(() => "?").join(", ")})
              AND NOT (q.kind IN ('sequence', 'ai_reply') AND COALESCE(l.automation_paused, 0) = 1
                       AND COALESCE(l.do_not_message, 0) = 0 AND l.archived_at IS NULL)
            ORDER BY ${KIND_PRIORITY_SQL} ASC, q.due_at ASC, q.id ASC
            LIMIT ${CLAIM_CANDIDATE_LIMIT}
          `)
          .all(nowMs, ...allowedKinds) as OutboundQueueRow[];

    if (candidates.length === 0) {
      if (automatedCapped || manualCapped) {
        // Something due but held back only by a cap? Report "cap" so the status page says why.
        const cappedKinds = ["manual", "scheduled", "ai_reply", "sequence"].filter((k) => !allowedKinds.includes(k));
        const held = await db
          .prepare(
            `SELECT 1 AS x FROM outbound_queue WHERE status = 'queued' AND due_at <= ? AND kind IN (${cappedKinds.map(() => "?").join(", ")}) LIMIT 1`
          )
          .get(capHorizon, ...cappedKinds);
        if (held) {
          return {
            item: null,
            reason: "cap" as const,
            retryAfterMs: allowedKinds.length > 0 ? 5_000 : msUntilLocalMidnight(nowMs, timezone),
          };
        }
      }
      return { item: null, reason: "empty", retryAfterMs: 5_000 };
    }

    // Query recent automated sends for gap checks
    const lastAutomatedRow = await db
      .prepare(`
        SELECT sent_at FROM outbound_queue
        WHERE kind IN ('sequence', 'ai_reply') AND status = 'sent' AND sent_at IS NOT NULL
        ORDER BY sent_at DESC LIMIT 1
      `)
      .get() as { sent_at: number } | undefined;
    const lastAutomatedSendMs = lastAutomatedRow?.sent_at ?? null;

    let soonest = Number.POSITIVE_INFINITY;
    let reason: "empty" | "gap" | "cap" | "quiet_hours" | "catchup" = "empty";

    for (const candidate of candidates) {
      const lead = candidate.lead_id
        ? (await db.prepare("SELECT * FROM lead WHERE id = ?").get(candidate.lead_id) as
            | { do_not_message: number; automation_paused: number; archived_at: number | null }
            | undefined)
        : undefined;

      if (lead?.do_not_message || lead?.archived_at) {
        const why = lead.do_not_message ? "do_not_message" : "archived";
        await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = ? WHERE id = ?").run(
          why,
          candidate.id
        );
        await stopEnrollmentForDeadRow(db, candidate, why, nowMs);
        continue;
      }

      // DS1 defense-in-depth: never send a queued drip step belonging to a disabled sequence.
      if (candidate.kind === "sequence" && candidate.enrollment_id) {
        const seq = (await db
          .prepare("SELECT s.enabled FROM sequence_enrollment e JOIN sequence s ON s.id = e.sequence_id WHERE e.id = ?")
          .get(candidate.enrollment_id)) as { enabled: number } | undefined;
        if (!seq || !seq.enabled) {
          await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = 'sequence_disabled' WHERE id = ?").run(
            candidate.id
          );
          await stopEnrollmentForDeadRow(db, candidate, "sequence_disabled", nowMs);
          continue;
        }
      }

      if (olderThanCatchup(candidate, nowMs, policy)) {
        await db.prepare("UPDATE outbound_queue SET status = 'expired', last_error = 'catchup_limit_exceeded' WHERE id = ?").run(
          candidate.id
        );
        await stopEnrollmentForDeadRow(db, candidate, "expired", nowMs);
        if (reason === "empty") reason = "catchup";
        continue;
      }

      // W1: a drip message never goes on a weekly off day or holiday (desk timezone). It moves to
      // the next open working minute; manual, scheduled and AI-reply rows are not held.
      if (candidate.kind === "sequence" && !candidate.allow_during_quiet_hours && dayOffReason(nowMs, policy, timezone)) {
        const open = nextDripOpen(nowMs, policy, timezone);
        await db.prepare("UPDATE outbound_queue SET due_at = ? WHERE id = ?").run(open, candidate.id);
        soonest = Math.min(soonest, open - nowMs);
        reason = "quiet_hours";
        continue;
      }

      const nowInQuiet = quietHoursCover(nowMs, policy, timezone);
      const dueInQuiet = quietHoursCover(candidate.due_at, policy, timezone);

      if ((nowInQuiet || dueInQuiet) && !candidate.allow_during_quiet_hours) {
        if (candidate.kind === "ai_reply") {
          await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = 'quiet_hours' WHERE id = ?").run(
            candidate.id
          );
          if (reason === "empty") reason = "quiet_hours";
          continue; // never roll an AI reply to morning
        }

        if (nowInQuiet) {
          const open = nextOpenAtOrAfter(nowMs, policy, timezone);
          await db.prepare("UPDATE outbound_queue SET due_at = ? WHERE id = ?").run(open, candidate.id);
          soonest = Math.min(soonest, open - nowMs);
          reason = "quiet_hours";
          continue;
        }

        const rolled = candidate.kind === "sequence"
          ? nextDripOpen(candidate.earliest_due_at, policy, timezone)
          : nextOpenMinute(candidate.earliest_due_at, policy, timezone);
        if (rolled > nowMs) {
          await db.prepare("UPDATE outbound_queue SET due_at = ? WHERE id = ?").run(rolled, candidate.id);
          soonest = Math.min(soonest, rolled - nowMs);
          reason = "quiet_hours";
          continue;
        }
      }

      const automated = candidate.kind === "sequence" || candidate.kind === "ai_reply";
      if (automated && lead?.automation_paused) {
        soonest = Math.min(soonest, 60_000);
        reason = "gap";
        continue;
      }

      if (capBlocks(candidate, counter, policy)) {
        soonest = Math.min(soonest, msUntilLocalMidnight(nowMs, timezone));
        reason = "cap";
        continue;
      }

      // Check same-lead gap
      let lastSameLeadSendMs: number | null = null;
      if (candidate.lead_id) {
        const lastSameLeadRow = await db
          .prepare(`
            SELECT sent_at FROM outbound_queue
            WHERE lead_id = ? AND kind IN ('sequence', 'ai_reply') AND status = 'sent' AND sent_at IS NOT NULL
            ORDER BY sent_at DESC LIMIT 1
          `)
          .get(candidate.lead_id) as { sent_at: number } | undefined;
        lastSameLeadSendMs = lastSameLeadRow?.sent_at ?? null;
      }

      if (gapBlocks(candidate, nowMs, lastAutomatedSendMs, lastSameLeadSendMs, policy)) {
        soonest = Math.min(soonest, msUntilKindGap(candidate, nowMs, lastAutomatedSendMs, lastSameLeadSendMs, policy));
        reason = "gap";
        continue;
      }

      // Found winner!
      const rawClaimToken = generateToken("clm_");
      const tokenHash = sha256(rawClaimToken);
      const claimExpiresAt = nowMs + 90_000;

      await db.prepare(`
        UPDATE outbound_queue
        SET
          status = 'claimed',
          claimed_by_device_id = ?,
          claimed_at = ?,
          claim_expires_at = ?,
          claim_token_hash = ?,
          ack_token_hash = ?
        WHERE id = ?
      `).run(deviceId, nowMs, claimExpiresAt, tokenHash, tokenHash, candidate.id);

      return {
        item: {
          outboundId: candidate.id,
          claimToken: rawClaimToken,
          toJid: candidate.to_jid,
          toE164: candidate.to_e164,
          needsResolve: Boolean(candidate.needs_resolve),
          body: candidate.body,
          kind: candidate.kind,
        },
        retryAfterMs: 0,
        reason: "claimed",
      };
    }

    if (candidates.length === 0) {
      return { item: null, reason: "empty", retryAfterMs: 5_000 };
    }

    return { item: null, reason, retryAfterMs: Number.isFinite(soonest) ? Math.max(soonest, 1000) : 5_000 };
  });
}
