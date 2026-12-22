/** W1: helpers behind Settings → "Drip days off" and the dashboard note (pure, tested). */
export const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/** Toggle one weekday; refuses to switch the 7th day off (drips would never go). */
export function toggleWeekday(days: number[], day: number): number[] {
  const set = new Set(days);
  if (set.has(day)) set.delete(day);
  else {
    if (set.size >= 6) return [...days].sort((a, b) => a - b);
    set.add(day);
  }
  return [...set].sort((a, b) => a - b);
}

export function isDateKey(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Add holiday dates; accepts one date or a pasted list ("2026-11-08, 2027-03-04"). Sorted, unique. */
export function addHolidayDates(dates: string[], input: string): { dates: string[]; invalid: string[] } {
  const set = new Set(dates);
  const invalid: string[] = [];
  for (const part of input.split(/[\s,;]+/)) {
    const t = part.trim();
    if (!t) continue;
    if (isDateKey(t)) set.add(t);
    else invalid.push(t);
  }
  return { dates: [...set].sort(), invalid };
}

export function removeHolidayDate(dates: string[], date: string): string[] {
  return dates.filter((d) => d !== date);
}

/** "8 Nov 2026 (Sun)" */
export function holidayLabel(date: string): string {
  if (!isDateKey(date)) return date;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  const month = dt.toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });
  return `${d} ${month} ${y} (${WEEKDAY_SHORT[dt.getUTCDay()]})`;
}

/** Past holidays are hidden from the list by default (they no longer matter). */
export function upcomingHolidays(dates: string[], todayKey: string): string[] {
  return dates.filter((d) => d >= todayKey);
}

/** Dashboard note when drips are off today, or null. */
export function dripDayNote(
  s: { closedToday: boolean; reason: "weekly_off" | "holiday" | null; weekday: string; reopensAt: string | null } | null | undefined,
  now = new Date()
): string | null {
  if (!s || !s.closedToday) return null;
  const why = s.reason === "holiday" ? "today is a holiday" : `${s.weekday} is your weekly off`;
  let when = "";
  if (s.reopensAt) {
    const t = new Date(s.reopensAt);
    if (!Number.isNaN(t.getTime())) {
      const sameYear = t.getFullYear() === now.getFullYear();
      when = ` They start again ${t.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) })}, ${t.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}.`;
    }
  }
  return `Drip messages are paused: ${why}. Manual messages and AI replies still go.${when}`;
}
