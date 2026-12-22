/**
 * AI provider and AI credits.
 *
 * The platform admin sets ONE AI provider (base URL, model, API key) in the admin console; every
 * client desk uses it. Each plan includes a number of AI replies per month (one credit = one
 * reply drafted by the model); the admin can grant a client extra credits on top. Credits reset
 * on the 1st of each month (the desk's own timezone). Billing-exempt desks (the admin's own) and
 * plans with -1 credits are unlimited.
 *
 * A desk that still has its own API key stored (set before AI moved to the admin side) keeps
 * using it; replies made with its own key are counted for the charts but not charged as credits.
 */
import type { Db } from "./db.js";
import type { AiSettingsRow } from "./ai.js";
import { getAccount } from "./tenancy.js";

export interface AiProviderRow {
  id: number;
  provider_base_url: string;
  model: string;
  api_key_ciphertext: string | null;
  api_key_nonce: string | null;
  api_key_last4: string | null;
  max_completion_tokens: number;
  updated_at: number;
}

export const UNLIMITED = -1;

export async function getAiProvider(control: Db): Promise<AiProviderRow> {
  const row = (await control.prepare("SELECT * FROM ai_provider WHERE id = 1").get()) as AiProviderRow | undefined;
  if (row) return row;
  const now = Date.now();
  await control.prepare("INSERT OR IGNORE INTO ai_provider (id, updated_at) VALUES (1, ?)").run(now);
  return (await control.prepare("SELECT * FROM ai_provider WHERE id = 1").get()) as AiProviderRow;
}

export interface EffectiveAi {
  source: "platform" | "own";
  providerBaseUrl: string;
  model: string;
  maxCompletionTokens: number;
  ciphertext: string | null;
  nonce: string | null;
}

/** Which provider a desk's AI replies use: its own stored key if it has one, else the platform's. */
export async function effectiveAi(control: Db, desk: AiSettingsRow | undefined): Promise<EffectiveAi> {
  if (desk?.api_key_ciphertext && desk.api_key_nonce) {
    return {
      source: "own",
      providerBaseUrl: desk.provider_base_url,
      model: desk.model,
      maxCompletionTokens: desk.max_completion_tokens,
      ciphertext: desk.api_key_ciphertext,
      nonce: desk.api_key_nonce,
    };
  }
  const p = await getAiProvider(control);
  return {
    source: "platform",
    providerBaseUrl: p.provider_base_url,
    model: p.model,
    maxCompletionTokens: p.max_completion_tokens,
    ciphertext: p.api_key_ciphertext,
    nonce: p.api_key_nonce,
  };
}

/** Timezone the admin console uses for "this month" (desks use their own). */
export function adminTimezone(): string {
  return process.env["LEAD_DESK_ADMIN_TIMEZONE"]?.trim() || "Asia/Kolkata";
}

export function localDay(now: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

/** First day of next month, as YYYY-MM-DD. */
function nextMonthStart(day: string): string {
  const [y, m] = day.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

export interface CreditStatus {
  unlimited: boolean;
  /** monthly allowance: plan credits + admin bonus (null when unlimited) */
  limit: number | null;
  planCredits: number;
  bonusCredits: number;
  /** credits charged this month (replies made with the platform key) */
  used: number;
  /** all AI replies this month, including ones made with the desk's own key */
  replies: number;
  remaining: number | null;
  month: string;
  resetsOn: string;
}

export async function creditStatus(control: Db, accountId: string, tz: string, now = Date.now()): Promise<CreditStatus> {
  const account = await getAccount(control, accountId);
  const plan = account?.plan_id
    ? ((await control.prepare("SELECT ai_credits FROM plan WHERE id = ?").get(account.plan_id)) as { ai_credits: number } | undefined)
    : undefined;
  const planCredits = Number(plan?.ai_credits ?? 0);
  const bonusCredits = Math.max(0, Number(account?.ai_bonus_credits ?? 0));
  const unlimited = Boolean(account?.billing_exempt) || planCredits === UNLIMITED;
  const today = localDay(now, tz);
  const month = today.slice(0, 7);
  const sums = (await control
    .prepare("SELECT COALESCE(SUM(platform_replies), 0) AS used, COALESCE(SUM(replies), 0) AS replies FROM ai_usage WHERE account_id = ? AND day >= ? AND day < ?")
    .get(accountId, `${month}-01`, nextMonthStart(today))) as { used: number; replies: number };
  const limit = unlimited ? null : Math.max(0, planCredits) + bonusCredits;
  return {
    unlimited,
    limit,
    planCredits,
    bonusCredits,
    used: Number(sums.used),
    replies: Number(sums.replies),
    remaining: limit === null ? null : Math.max(0, limit - Number(sums.used)),
    month,
    resetsOn: nextMonthStart(today),
  };
}

/** Count one AI reply. `charged` = made with the platform key (uses a credit). */
export async function recordAiUsage(control: Db, accountId: string, tz: string, charged: boolean, now = Date.now()): Promise<void> {
  await control
    .prepare(
      `INSERT INTO ai_usage (account_id, day, replies, platform_replies) VALUES (?, ?, 1, ?)
       ON CONFLICT(account_id, day) DO UPDATE SET replies = replies + 1, platform_replies = platform_replies + excluded.platform_replies`
    )
    .run(accountId, localDay(now, tz), charged ? 1 : 0);
}

/** Daily AI replies for a date range (inclusive day keys), for the dashboard chart. */
export async function aiUsageByDay(control: Db, accountId: string, fromDay: string, toDay: string): Promise<Map<string, number>> {
  const rows = (await control
    .prepare("SELECT day, replies FROM ai_usage WHERE account_id = ? AND day >= ? AND day <= ?")
    .all(accountId, fromDay, toDay)) as Array<{ day: string; replies: number }>;
  return new Map(rows.map((r) => [r.day, Number(r.replies)]));
}
