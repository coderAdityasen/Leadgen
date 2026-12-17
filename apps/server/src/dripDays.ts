/**
 * Drip days off (W1).
 *
 * Quiet hours only knew a daily HH:MM window, so drip (sequence) messages went out on the
 * business's weekly off (Sunday for most offices) and on holidays (Diwali, Holi, 15 August):
 * customers called back to a closed office, and "Happy Diwali" day got a "your GST return is due"
 * reminder. The desk policy now has weekly off days and holiday dates. On those days, in the
 * desk timezone, sequence messages are held and move to the next open working minute (quiet
 * hours still apply on that day). Manual sends, scheduled messages (the operator picked the time)
 * and AI replies to a customer who wrote in are not held.
 */
import { msUntilLocalMidnight, quietHoursCover, type DeskPolicy } from "./policy.js";

// Formatters are cached per timezone: nextDripOpen runs once per queued row when days off change
// (10k-lead backlogs), and building an Intl formatter per call was the slow part.
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(kind: "date" | "weekday" | "hm", timezone: string): Intl.DateTimeFormat {
  const key = `${kind}|${timezone}`;
  let f = fmtCache.get(key);
  if (!f) {
    f = kind === "date"
      ? new Intl.DateTimeFormat("en-CA", { timeZone: timezone })
      : kind === "weekday"
        ? new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "long" })
        : new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour12: false, hour: "2-digit", minute: "2-digit" });
    fmtCache.set(key, f);
  }
  return f;
}

function localMinuteOfDay(ms: number, timezone: string): number {
  let hh = 0, mm = 0;
  for (const p of fmt("hm", timezone).formatToParts(new Date(ms))) {
    if (p.type === "hour") hh = parseInt(p.value, 10) % 24;
    if (p.type === "minute") mm = parseInt(p.value, 10);
  }
  return hh * 60 + mm;
}

function parseHM(hhmm: string): number {
  const [h, m] = hhmm.split(":");
  return parseInt(h || "0", 10) * 60 + parseInt(m || "0", 10);
}

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
export const MAX_CLOSED_DATES = 100;

type DaysOffPolicy = Pick<DeskPolicy, "quiet_hours_enabled" | "quiet_start" | "quiet_end"> & {
  closed_weekdays?: string | null;
  closed_dates?: string | null;
};

/** "0,6" -> [0, 6]; ignores junk, duplicates and out-of-range values. */
export function parseClosedWeekdays(raw: string | null | undefined): number[] {
  if (!raw) return [];
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const t = part.trim();
    if (!/^[0-6]$/.test(t)) continue;
    out.add(Number(t));
  }
  return [...out].sort((a, b) => a - b);
}

export function isValidDateKey(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** "2026-11-08,2026-03-04" -> sorted, de-duplicated valid dates. */
export function parseClosedDates(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const t = part.trim();
    if (isValidDateKey(t)) out.add(t);
  }
  return [...out].sort();
}

/** Validate the API input. Returns null when invalid (all 7 days off is refused: drips would never go). */
export function normalizeClosedWeekdays(input: unknown): number[] | null {
  if (!Array.isArray(input)) return null;
  const out = new Set<number>();
  for (const v of input) {
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 6) return null;
    out.add(v as number);
  }
  if (out.size > 6) return null;
  return [...out].sort((a, b) => a - b);
}

export function normalizeClosedDates(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out = new Set<string>();
  for (const v of input) {
    if (typeof v !== "string" || !isValidDateKey(v.trim())) return null;
    out.add(v.trim());
  }
  if (out.size > MAX_CLOSED_DATES) return null;
  return [...out].sort();
}

/** Local calendar date (YYYY-MM-DD) of an instant in the desk timezone. */
export function localDateKey(ms: number, timezone: string): string {
  return fmt("date", timezone).format(new Date(ms));
}

/** Local weekday (0 = Sunday) of an instant in the desk timezone. */
export function localWeekday(ms: number, timezone: string): number {
  const name = fmt("weekday", timezone).format(new Date(ms));
  const i = (WEEKDAY_NAMES as readonly string[]).indexOf(name);
  return i < 0 ? 0 : i;
}

export type DayOffReason = "weekly_off" | "holiday";

/** Why drips are off on the local day of `ms`, or null on a working day. */
export function dayOffReason(ms: number, policy: DaysOffPolicy, timezone: string): DayOffReason | null {
  const dates = parseClosedDates(policy.closed_dates);
  if (dates.length > 0 && dates.includes(localDateKey(ms, timezone))) return "holiday";
  const weekdays = parseClosedWeekdays(policy.closed_weekdays);
  if (weekdays.length > 0 && weekdays.includes(localWeekday(ms, timezone))) return "weekly_off";
  return null;
}

/** True when a drip message may not go at `ms`: a day off or quiet hours. */
export function dripBlocked(ms: number, policy: DaysOffPolicy, timezone: string): boolean {
  return dayOffReason(ms, policy, timezone) !== null || quietHoursCover(ms, policy as DeskPolicy, timezone);
}

/**
 * First instant at or after `ms` when a drip message may go: skips days off (to the next local
 * midnight) and quiet hours, repeatedly (quiet hours can end on a day off). Bounded at ~400 days.
 */
export function nextDripOpen(ms: number, policy: DaysOffPolicy, timezone: string): number {
  let t = ms;
  for (let i = 0; i < 800; i++) {
    if (dayOffReason(t, policy, timezone) !== null) {
      t = t + msUntilLocalMidnight(t, timezone); // 00:00:00 of the next local day
      continue;
    }
    if (quietHoursCover(t, policy as DeskPolicy, timezone)) {
      // Jump straight to the quiet window's end minute (the loop re-checks it, e.g. a DST shift).
      const diff = (parseHM(policy.quiet_end) - localMinuteOfDay(t, timezone) + 1440) % 1440;
      const open = Math.floor(t / 60_000) * 60_000 + Math.max(diff, 1) * 60_000;
      if (open <= t) return t;
      t = open;
      continue;
    }
    return t;
  }
  return ms;
}

/** Drip state for the dashboard: off today and when drips start again. */
export function dripDayStatus(nowMs: number, policy: DaysOffPolicy, timezone: string) {
  const reason = dayOffReason(nowMs, policy, timezone);
  return {
    closedToday: reason !== null,
    reason,
    weekday: WEEKDAY_NAMES[localWeekday(nowMs, timezone)],
    reopensAt: reason !== null ? new Date(nextDripOpen(nowMs, policy, timezone)).toISOString() : null,
    closedWeekdays: parseClosedWeekdays(policy.closed_weekdays),
    upcomingHolidays: parseClosedDates(policy.closed_dates).filter((d) => d >= localDateKey(nowMs, timezone)).slice(0, 5),
  };
}
