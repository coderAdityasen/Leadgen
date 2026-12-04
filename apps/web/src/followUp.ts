/**
 * Follow-up reminder helpers for the dashboard (pure, no React; tested from the server suite).
 * Times are shown in the browser's local time; the server decides "today" in the desk timezone.
 */

export type FollowUpTone = "overdue" | "today" | "upcoming";
export type FollowUpFilter = "" | "due" | "overdue" | "today" | "upcoming" | "set" | "none";

export const FOLLOW_UP_FILTERS: { value: FollowUpFilter; label: string }[] = [
  { value: "", label: "Any" },
  { value: "due", label: "Due today (incl. overdue)" },
  { value: "overdue", label: "Overdue" },
  { value: "today", label: "Later today" },
  { value: "upcoming", label: "Upcoming" },
  { value: "set", label: "Has a follow-up" },
  { value: "none", label: "No follow-up" },
];

export function isFollowUpFilter(v: string | null | undefined): v is Exclude<FollowUpFilter, ""> {
  return !!v && FOLLOW_UP_FILTERS.some((f) => f.value === v && v !== "");
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

function timeText(d: Date): string {
  return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

/** "Overdue · 3 Dec, 4:00 pm", "Today · 4:00 pm", "Tomorrow · 11:00 am", "Mon 7 Dec · 11:00 am". */
export function followUpLabel(iso: string | null | undefined, now: Date = new Date()): { text: string; tone: FollowUpTone } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const dayDiff = Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / 86_400_000);
  if (d.getTime() < now.getTime()) {
    const when = dayDiff === 0 ? timeText(d) : `${d.toLocaleDateString("en-IN", { day: "numeric", month: "short" })}, ${timeText(d)}`;
    return { text: `Overdue · ${when}`, tone: "overdue" };
  }
  if (dayDiff === 0) return { text: `Today · ${timeText(d)}`, tone: "today" };
  if (dayDiff === 1) return { text: `Tomorrow · ${timeText(d)}`, tone: "upcoming" };
  const date = d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  return { text: `${date} · ${timeText(d)}`, tone: "upcoming" };
}

const at = (base: Date, addDays: number, hour: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + addDays, hour, 0, 0, 0);

/** One-click choices: in 2 hours, tomorrow 10 am, in 3 days 10 am, next Monday 10 am. */
export function quickFollowUps(now: Date = new Date()): { label: string; iso: string }[] {
  const inTwoHours = new Date(now.getTime() + 2 * 3600_000);
  inTwoHours.setSeconds(0, 0);
  const daysToMonday = ((8 - now.getDay()) % 7) || 7;
  return [
    { label: "In 2 hours", iso: inTwoHours.toISOString() },
    { label: "Tomorrow 10 am", iso: at(now, 1, 10).toISOString() },
    { label: "In 3 days", iso: at(now, 3, 10).toISOString() },
    { label: "Next Monday", iso: at(now, daysToMonday, 10).toISOString() },
  ];
}

/** ISO -> value for <input type="datetime-local"> in local time ("2026-12-07T11:00"). */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** <input type="datetime-local"> value (local time) -> ISO with the right offset, or null. */
export function fromLocalInput(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
