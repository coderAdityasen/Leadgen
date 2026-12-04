/**
 * Follow-up reminders (2026-12-04 complaint, used-car dealership): a lead can carry
 * "get back to them at <time>, about <note>". The board filters on it, the dashboard shows
 * today's call list and the overdue count, and the team clears it when done.
 *
 * "Today" is the operator's timezone (operator.timezone, same clock as the daily cap).
 */
import type { Db } from "./db.js";
import { msUntilLocalMidnight } from "./policy.js";

export type FollowUpScope = "due" | "overdue" | "today" | "upcoming" | "set" | "none";
export const FOLLOW_UP_SCOPES: FollowUpScope[] = ["due", "overdue", "today", "upcoming", "set", "none"];

export const FOLLOW_UP_NOTE_MAX = 500;
/** Furthest a follow-up may be planned (5 years) and earliest accepted (1 year back, for imports of overdue work). */
const MAX_AHEAD_MS = 5 * 365 * 24 * 3600 * 1000;
const MAX_BEHIND_MS = 365 * 24 * 3600 * 1000;

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * followUpAt from an API body: ISO string, epoch ms, or null (clear). undefined = not given.
 * A date-only "2026-12-07" is rejected on purpose: the browser sends a full local time with offset.
 */
export function parseFollowUpAt(value: unknown, nowMs: number): Parsed<number | null | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === "") return { ok: true, value: null };
  let ms: number;
  if (typeof value === "number" && Number.isFinite(value)) ms = Math.round(value);
  else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value.trim())) ms = Date.parse(value.trim());
  else return { ok: false, message: "followUpAt must be an ISO date-time (e.g. 2026-12-07T11:00:00+05:30), epoch ms, or null." };
  if (!Number.isFinite(ms)) return { ok: false, message: "followUpAt is not a valid date-time." };
  if (ms > nowMs + MAX_AHEAD_MS) return { ok: false, message: "followUpAt can be at most 5 years ahead." };
  if (ms < nowMs - MAX_BEHIND_MS) return { ok: false, message: "followUpAt can be at most 1 year in the past." };
  return { ok: true, value: ms };
}

export function parseFollowUpNote(value: unknown): Parsed<string | null | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, message: "followUpNote must be a string or null." };
  const t = value.replace(/\s+/g, " ").trim();
  if (t.length > FOLLOW_UP_NOTE_MAX) return { ok: false, message: `followUpNote must be at most ${FOLLOW_UP_NOTE_MAX} characters.` };
  return { ok: true, value: t || null };
}

export function parseFollowUpScope(v: unknown): FollowUpScope | undefined {
  return typeof v === "string" && (FOLLOW_UP_SCOPES as string[]).includes(v) ? (v as FollowUpScope) : undefined;
}

export interface FollowUpClock {
  now: number;
  /** First millisecond of tomorrow in the operator's timezone. */
  dayEnd: number;
  timezone: string;
}

export async function deskTimezone(db: Db): Promise<string> {
  const row = await db.prepare("SELECT timezone FROM operator LIMIT 1").get() as { timezone: string } | undefined;
  const tz = row?.timezone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function clockFor(nowMs: number, timezone: string): FollowUpClock {
  return { now: nowMs, dayEnd: nowMs + msUntilLocalMidnight(nowMs, timezone), timezone };
}

export async function followUpClock(db: Db, nowMs = Date.now()): Promise<FollowUpClock> {
  return clockFor(nowMs, await deskTimezone(db));
}

/** SQL condition for a scope (expects `lead l`). */
export function followUpCondition(scope: FollowUpScope, clock: FollowUpClock): { sql: string; params: number[] } {
  switch (scope) {
    case "overdue":
      return { sql: "l.follow_up_at IS NOT NULL AND l.follow_up_at < ?", params: [clock.now] };
    case "today":
      return { sql: "l.follow_up_at IS NOT NULL AND l.follow_up_at >= ? AND l.follow_up_at < ?", params: [clock.now, clock.dayEnd] };
    case "due":
      return { sql: "l.follow_up_at IS NOT NULL AND l.follow_up_at < ?", params: [clock.dayEnd] };
    case "upcoming":
      return { sql: "l.follow_up_at IS NOT NULL AND l.follow_up_at >= ?", params: [clock.dayEnd] };
    case "set":
      return { sql: "l.follow_up_at IS NOT NULL", params: [] };
    case "none":
      return { sql: "l.follow_up_at IS NULL", params: [] };
  }
}

/** Overdue / later today / upcoming counts of live (not archived) leads. */
export async function followUpCounts(db: Db, clock: FollowUpClock) {
  const row = await db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN follow_up_at < ? THEN 1 ELSE 0 END), 0) AS overdue,
      COALESCE(SUM(CASE WHEN follow_up_at >= ? AND follow_up_at < ? THEN 1 ELSE 0 END), 0) AS today,
      COALESCE(SUM(CASE WHEN follow_up_at >= ? THEN 1 ELSE 0 END), 0) AS upcoming
    FROM lead WHERE follow_up_at IS NOT NULL AND archived_at IS NULL
  `).get(clock.now, clock.now, clock.dayEnd, clock.dayEnd) as { overdue: number; today: number; upcoming: number };
  return { overdue: Number(row.overdue), today: Number(row.today), upcoming: Number(row.upcoming) };
}

export function encodeFollowUpCursor(row: { follow_up_at: number; id: string }): string {
  return Buffer.from(`${row.follow_up_at}:${row.id}`).toString("base64url");
}

export function decodeFollowUpCursor(cursor: string | undefined): { at: number; id: string } | null {
  if (!cursor) return null;
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split(":");
    const at = Number(ts);
    if (!Number.isFinite(at) || !id) return null;
    return { at, id };
  } catch {
    return null;
  }
}
