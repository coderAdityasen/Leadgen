import type { CreditStatus } from "../types.js";

const nf = new Intl.NumberFormat();

/** "Resets on 1 Jan" from a YYYY-MM-DD day key. */
export function resetsLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function creditsHeadline(c: CreditStatus): string {
  if (c.unlimited) return `${nf.format(c.replies)} AI replies this month · unlimited`;
  return `${nf.format(c.used)} of ${nf.format(c.limit ?? 0)} AI replies used`;
}

/**
 * This month's AI replies against the plan's allowance: a thin meter plus the numbers.
 * Colour turns amber at 80% and red when used up; the text always says the same thing.
 */
export function CreditMeter({ credits, compact = false }: { credits: CreditStatus; compact?: boolean }) {
  const limit = credits.limit ?? 0;
  const pct = credits.unlimited ? 0 : limit > 0 ? Math.min(100, Math.round((credits.used / limit) * 100)) : 100;
  const tone = credits.unlimited
    ? "bg-emerald-500"
    : pct >= 100
      ? "bg-rose-500"
      : pct >= 80
        ? "bg-amber-500"
        : "bg-indigo-500";
  const noAi = !credits.unlimited && limit === 0;
  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className={`font-semibold text-slate-900 dark:text-white ${compact ? "text-sm" : "text-base"}`}>
          {noAi ? "AI replies are not included in your plan" : creditsHeadline(credits)}
        </span>
        <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
          {credits.unlimited
            ? "No monthly limit"
            : noAi
              ? "Ask your admin to add AI credits"
              : `${nf.format(credits.remaining ?? 0)} left · resets ${resetsLabel(credits.resetsOn)}`}
        </span>
      </div>
      {!credits.unlimited && (
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={credits.used}
          aria-label="AI replies used this month"
        >
          <div className={`h-full rounded-full ${tone} transition-[width] duration-500`} style={{ width: `${noAi ? 0 : pct}%` }} />
        </div>
      )}
      {!compact && credits.bonusCredits > 0 && !credits.unlimited && (
        <p className="m-0 text-xs text-slate-500 dark:text-slate-400">
          Includes {nf.format(credits.bonusCredits)} extra replies from your admin on top of the plan's {nf.format(Math.max(0, credits.planCredits))}.
        </p>
      )}
    </div>
  );
}

export function planCreditsLabel(aiCredits: number): string {
  if (aiCredits < 0) return "Unlimited AI replies";
  if (aiCredits === 0) return "No AI replies";
  return `${nf.format(aiCredits)} AI replies / month`;
}
