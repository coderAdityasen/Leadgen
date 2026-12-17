/**
 * Opt-out (STOP) handling and "a reply stops the drip".
 *
 * A message opts the lead out only when the WHOLE message, normalised, equals one of the
 * desk's opt-out keywords. "STOP", "Stop.", "stop 🙏" and "UNSUBSCRIBE!!" match; "please don't
 * stop the demo" does not. That keeps false positives (losing a real lead) rare.
 */
import type { Db } from "./db.js";

export const DEFAULT_OPT_OUT_KEYWORDS = [
  "stop", "stop all", "stopall", "unsubscribe", "opt out", "optout", "remove me",
  "dont message me", "do not message me", "band karo", "band kro", "mat bhejo", "message mat karo",
];
export const DEFAULT_OPT_IN_KEYWORDS = ["start", "unstop", "subscribe"];

/** Lower case, strip everything that is not a letter/number/space, collapse spaces. */
export function normalizeForKeyword(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitKeywords(csv: string): string[] {
  return csv
    .split(",")
    .map((k) => normalizeForKeyword(k))
    .filter((k) => k.length > 0);
}

/** Validate and normalise a keyword list from the API. Returns null when invalid. */
export function normalizeKeywordList(input: unknown[]): string[] | null {
  if (input.length > 30) return null;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return null;
    const k = normalizeForKeyword(raw);
    if (k.length < 1 || k.length > 40) return null;
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function matchesKeyword(text: string, keywords: string[]): boolean {
  const n = normalizeForKeyword(text);
  if (!n || n.length > 60) return false;
  return keywords.includes(n);
}

/**
 * The opt-out keywords in force. The list can never be empty (the API refuses that), so a
 * missing or empty value means the column is missing / unreadable: use the defaults rather than
 * silently ignoring every STOP (bug N11).
 */
export function effectiveOptOutKeywords(csv: string | null | undefined): string[] {
  const list = splitKeywords(csv ?? "");
  return list.length > 0 ? list : [...DEFAULT_OPT_OUT_KEYWORDS];
}

export interface InboundRulePolicy {
  opt_out_keywords?: string | null;
  opt_in_keywords?: string | null;
  stop_sequence_on_reply?: number | null;
}

export type InboundRuleOutcome = "opted_out" | "opted_in" | "replied" | null;

/**
 * Apply the side effects of a customer message (not fromMe) to its lead, idempotently:
 *  - opt-out keyword: do_not_message = 1, stop active sequence, cancel everything queued;
 *  - opt-in keyword: clears an opt-out that a keyword set (never one an operator set);
 *  - any other reply: stop the active sequence when the desk policy says so.
 * Only messages newer than the enrollment start stop it, so a late/backfilled old message
 * never kills a drip the operator started after it.
 */
export async function applyInboundRules(
  db: Db,
  args: { leadId: string; text: string; waTimestampMs: number; nowMs: number; policy: InboundRulePolicy }
): Promise<InboundRuleOutcome> {
  const { leadId, text, waTimestampMs, nowMs, policy } = args;
  const optOut = effectiveOptOutKeywords(policy.opt_out_keywords);
  const optIn = splitKeywords(policy.opt_in_keywords ?? DEFAULT_OPT_IN_KEYWORDS.join(","));

  return await db.transaction(async () => {
    const lead = (await db
      .prepare("SELECT id, do_not_message, do_not_message_reason, do_not_message_at FROM lead WHERE id = ?")
      .get(leadId)) as
      | { id: string; do_not_message: number; do_not_message_reason: string | null; do_not_message_at: number | null }
      | undefined;
    if (!lead) return null;

    if (matchesKeyword(text, optOut)) {
      if (!lead.do_not_message) {
        await db
          .prepare(
            "UPDATE lead SET do_not_message = 1, do_not_message_reason = 'opt_out_keyword', do_not_message_at = ?, updated_at = ? WHERE id = ?"
          )
          .run(waTimestampMs, nowMs, leadId);
      }
      await stopLeadAutomation(db, leadId, "opted_out", nowMs, { cancelAllQueued: true });
      return "opted_out";
    }

    if (matchesKeyword(text, optIn)) {
      // Only undo a keyword opt-out, and only with a message newer than that opt-out.
      if (
        lead.do_not_message &&
        lead.do_not_message_reason === "opt_out_keyword" &&
        (lead.do_not_message_at == null || waTimestampMs > lead.do_not_message_at)
      ) {
        await db
          .prepare(
            "UPDATE lead SET do_not_message = 0, do_not_message_reason = NULL, do_not_message_at = NULL, updated_at = ? WHERE id = ?"
          )
          .run(nowMs, leadId);
        return "opted_in";
      }
    }

    // Per sequence: sequence.stop_on_reply NULL follows the desk default. Sequences set to keep
    // running on reply stay active, and their queued steps stay queued.
    if (!lead.do_not_message) {
      const stopped = await stopLeadAutomation(db, leadId, "replied", nowMs, {
        cancelAllQueued: false,
        onlyIfStartedBefore: waTimestampMs,
        onlyWhenStopsOnReply: true,
        deskStopOnReply: Boolean(policy.stop_sequence_on_reply ?? 1),
      });
      if (stopped) return "replied";
    }
    return null;
  });
}

/**
 * Stop the lead's active enrollment(s) and cancel their unsent rows. With cancelAllQueued, every
 * unsent outbound row of the lead (manual, scheduled, AI drafts) is cancelled too (opt-out).
 * With onlyWhenStopsOnReply, only enrollments whose sequence stops on a reply are stopped, and
 * only the queued rows of those enrollments are cancelled.
 * Returns true when at least one active enrollment was stopped.
 */
export async function stopLeadAutomation(
  db: Db,
  leadId: string,
  reason: string,
  nowMs: number,
  opts: {
    cancelAllQueued: boolean;
    onlyIfStartedBefore?: number;
    onlyWhenStopsOnReply?: boolean;
    deskStopOnReply?: boolean;
  }
): Promise<boolean> {
  const enrollments = (await db
    .prepare(
      "SELECT e.id, e.started_at, s.stop_on_reply FROM sequence_enrollment e LEFT JOIN sequence s ON s.id = e.sequence_id WHERE e.lead_id = ? AND e.status = 'active'"
    )
    .all(leadId)) as { id: string; started_at: number; stop_on_reply: number | null }[];

  let stopped = false;
  for (const enrollment of enrollments) {
    if (opts.onlyIfStartedBefore != null && !(enrollment.started_at < opts.onlyIfStartedBefore)) continue;
    if (opts.onlyWhenStopsOnReply && !effectiveStopOnReply(enrollment.stop_on_reply, opts.deskStopOnReply ?? true)) continue;
    const res = await db
      .prepare(
        "UPDATE sequence_enrollment SET status = 'stopped', stopped_at = ?, stop_reason = ? WHERE id = ? AND status = 'active'"
      )
      .run(nowMs, reason, enrollment.id);
    if ((res as { changes?: number }).changes === 0) continue;
    await db
      .prepare(
        "UPDATE outbound_queue SET status = 'cancelled', last_error = ? WHERE enrollment_id = ? AND status IN ('queued', 'needs_approval')"
      )
      .run(reason, enrollment.id);
    stopped = true;
  }

  if (opts.cancelAllQueued) {
    await db
      .prepare(
        "UPDATE outbound_queue SET status = 'cancelled', last_error = ? WHERE lead_id = ? AND status IN ('queued', 'needs_approval')"
      )
      .run(reason, leadId);
  }
  return stopped;
}

/** Per-sequence setting (NULL = inherit) resolved against the desk default. */
export function effectiveStopOnReply(sequenceSetting: number | null | undefined, deskDefault: boolean): boolean {
  return sequenceSetting == null ? deskDefault : Boolean(sequenceSetting);
}
