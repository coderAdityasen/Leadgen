/** SD1: sequence step delay in Hours / Days (the API still stores delaySeconds). Pure, tested. */

export type DelayUnit = "hours" | "days";

export const UNIT_SECONDS: Record<DelayUnit, number> = { hours: 3600, days: 86400 };
/** Server limit: delaySeconds must be between 0 and 2592000 (30 days). */
export const MAX_DELAY_SECONDS = 2_592_000;

export interface DelayInput {
  value: string;
  unit: DelayUnit;
}

/** Clean number text: no floating-point noise, at most 2 decimals. */
export function formatAmount(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 100) / 100);
}

/**
 * Initialise the editor for a stored delay.
 * 0 -> "0" hours; whole days -> days; anything else -> hours (e.g. 5400 -> 1.5 hours).
 */
export function delayToInput(seconds: number): DelayInput {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s === 0) return { value: "0", unit: "hours" };
  if (s % UNIT_SECONDS.days === 0) return { value: String(s / UNIT_SECONDS.days), unit: "days" };
  return { value: formatAmount(s / UNIT_SECONDS.hours), unit: "hours" };
}

/** Hours -> value * 3600, days -> value * 86400, rounded to whole seconds, clamped to 0..30 days. Blank / invalid -> 0. */
export function inputToDelaySeconds(value: string | number, unit: DelayUnit): number {
  const n = typeof value === "number" ? value : parseFloat(String(value).replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.round(n * UNIT_SECONDS[unit])));
}

/** Largest value allowed for a unit (30 days or 720 hours). */
export function maxForUnit(unit: DelayUnit): number {
  return MAX_DELAY_SECONDS / UNIT_SECONDS[unit];
}

/**
 * Switch the toggle unit while keeping the same delay: 48 hours <-> 2 days.
 * 0 stays 0. A blank field stays blank.
 */
export function switchUnit(input: DelayInput, unit: DelayUnit): DelayInput {
  if (unit === input.unit) return input;
  if (input.value.trim() === "") return { value: "", unit };
  const seconds = inputToDelaySeconds(input.value, input.unit);
  return { value: formatAmount(seconds / UNIT_SECONDS[unit]), unit };
}

/** Label for a step delay: "Send immediately on enroll", "Wait 4 hours", "Wait 1.5 hours", "Wait 2 days". */
export function formatDelay(seconds: number): string {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s === 0) return "Send immediately on enroll";
  if (s >= UNIT_SECONDS.days) {
    const d = formatAmount(s / UNIT_SECONDS.days);
    return `Wait ${d} ${d === "1" ? "day" : "days"}`;
  }
  const h = formatAmount(s / UNIT_SECONDS.hours);
  return `Wait ${h} ${h === "1" ? "hour" : "hours"}`;
}
