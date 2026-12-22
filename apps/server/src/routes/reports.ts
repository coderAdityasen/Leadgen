/**
 * Dashboard analytics.
 *
 *  GET /reports/overview?days=7|30|90
 *
 * Everything is counted in the operator's timezone: a "day" is a local calendar day, and the
 * range is the last `days` local days including today. Merged duplicates are never counted as
 * new leads (the lead they were merged into already is).
 */
import type { FastifyPluginAsync } from "fastify";
import { requireOperatorSession } from "../auth.js";
import { aiUsageByDay, creditStatus } from "../aiCredits.js";
import { currentAccountId } from "../tenancy.js";

const ALLOWED_DAYS = [7, 30, 90] as const;
const DAY_MS = 86_400_000;
/** Counts are grouped in 15-minute slices in SQL, then folded into local days (works for +05:30, +05:45 …). */
const SLICE_MS = 900_000;

type Origin = "inbound" | "manual" | "import" | "extension" | "other";
const ORIGINS: Origin[] = ["inbound", "manual", "import", "extension", "other"];

interface Parts {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function zonedParts(ms: number, timeZone: string): Parts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (positive east of Greenwich). */
function tzOffsetMs(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - (ms - (ms % 1000));
}

/** Epoch ms of local midnight that starts the calendar day y-m-d in `timeZone`. */
export function localMidnight(y: number, m: number, d: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - tzOffsetMs(guess, timeZone);
  // Second pass settles days where the offset changes (DST) between the guess and the answer.
  return guess - tzOffsetMs(first, timeZone);
}

function validTimeZone(tz: string | undefined | null): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

export const reportsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/reports/overview", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const q = (request.query ?? {}) as { days?: string };
    const requested = Number(q.days ?? 30);
    if (!ALLOWED_DAYS.includes(requested as (typeof ALLOWED_DAYS)[number])) {
      return reply.code(400).send({ error: { code: "validation", message: "days must be 7, 30 or 90.", details: {} } });
    }
    const days = requested;
    const db = app.db;
    const now = Date.now();

    const operator = (await db.prepare("SELECT timezone FROM operator LIMIT 1").get()) as { timezone: string } | undefined;
    const timeZone = validTimeZone(operator?.timezone);

    // Local calendar days, oldest first, ending today.
    const today = zonedParts(now, timeZone);
    const todayUtc = Date.UTC(today.y, today.m - 1, today.d);
    const dayKeys: string[] = [];
    for (let i = days - 1; i >= 0; i--) dayKeys.push(new Date(todayUtc - i * DAY_MS).toISOString().slice(0, 10));
    const startOf = (key: string) => {
      const [y, m, d] = key.split("-").map(Number) as [number, number, number];
      return localMidnight(y, m, d, timeZone);
    };
    const from = startOf(dayKeys[0]!);
    const prevFirst = new Date(todayUtc - (2 * days - 1) * DAY_MS).toISOString().slice(0, 10);
    const prevFrom = startOf(prevFirst);
    const to = now + 1;

    const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone }); // YYYY-MM-DD
    const keyCache = new Map<number, string>();
    const sliceKey = (slice: number) => {
      let k = keyCache.get(slice);
      if (k === undefined) {
        k = dayOf.format(new Date(slice * SLICE_MS));
        keyCache.set(slice, k);
      }
      return k;
    };

    const daily = new Map(dayKeys.map((k) => [k, { date: k, newLeads: 0, sent: 0, received: 0 }]));

    // New leads per day.
    const leadSlices = (await db
      .prepare(`
        SELECT CAST(created_at / ${SLICE_MS} AS INTEGER) AS slice, COUNT(*) AS n
        FROM lead
        WHERE created_at >= ? AND created_at < ? AND merged_into IS NULL
        GROUP BY slice
      `)
      .all(from, to)) as { slice: number; n: number }[];
    for (const r of leadSlices) {
      const row = daily.get(sliceKey(Number(r.slice)));
      if (row) row.newLeads += Number(r.n);
    }

    // Messages per day, by when WhatsApp says they were sent.
    const msgSlices = (await db
      .prepare(`
        SELECT CAST(wa_timestamp / ${SLICE_MS} AS INTEGER) AS slice, direction, COUNT(*) AS n
        FROM message_log
        WHERE wa_timestamp >= ? AND wa_timestamp < ?
        GROUP BY slice, direction
      `)
      .all(from, to)) as { slice: number; direction: string; n: number }[];
    for (const r of msgSlices) {
      const row = daily.get(sliceKey(Number(r.slice)));
      if (!row) continue;
      if (r.direction === "outbound") row.sent += Number(r.n);
      else row.received += Number(r.n);
    }

    const dailyRows = [...daily.values()];
    const sum = (k: "newLeads" | "sent" | "received") => dailyRows.reduce((n, r) => n + r[k], 0);

    // The previous period of the same length, for the change shown under each number.
    const prevLeads = (await db
      .prepare("SELECT COUNT(*) AS n FROM lead WHERE created_at >= ? AND created_at < ? AND merged_into IS NULL")
      .get(prevFrom, from)) as { n: number };
    const prevMsgs = (await db
      .prepare(`
        SELECT SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END) AS sent,
               SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END) AS received
        FROM message_log WHERE wa_timestamp >= ? AND wa_timestamp < ?
      `)
      .get(prevFrom, from)) as { sent: number | null; received: number | null };

    // Reply rate: of the leads we messaged in the range, how many wrote back after our first message.
    const replyRow = (await db
      .prepare(`
        SELECT COUNT(*) AS contacted,
          SUM(CASE WHEN EXISTS (
            SELECT 1 FROM message_log i
            WHERE i.lead_id = o.lead_id AND i.direction = 'inbound' AND i.wa_timestamp > o.first_out AND i.wa_timestamp < ?
          ) THEN 1 ELSE 0 END) AS replied
        FROM (
          SELECT lead_id, MIN(wa_timestamp) AS first_out FROM message_log
          WHERE direction = 'outbound' AND lead_id IS NOT NULL AND wa_timestamp >= ? AND wa_timestamp < ?
          GROUP BY lead_id
        ) o
      `)
      .get(to, from, to)) as { contacted: number; replied: number | null };
    const contacted = Number(replyRow?.contacted ?? 0);
    const replied = Number(replyRow?.replied ?? 0);

    // Pipeline right now (archived leads are off the board).
    const stages = (await db
      .prepare(`
        SELECT s.id, s.name, s.position,
          (SELECT COUNT(*) FROM lead l WHERE l.stage_id = s.id AND l.archived_at IS NULL) AS count
        FROM stage s ORDER BY s.position
      `)
      .all()) as { id: string; name: string; position: number; count: number }[];
    const activeLeads = stages.reduce((n, s) => n + Number(s.count), 0);

    // Leads won among the new leads of the range: the stage named "Won", if the desk has one.
    const wonStage = stages.find((s) => /\bwon\b/i.test(s.name)) ?? null;
    let won: number | null = null;
    if (wonStage) {
      const w = (await db
        .prepare("SELECT COUNT(*) AS n FROM lead WHERE stage_id = ? AND created_at >= ? AND created_at < ? AND merged_into IS NULL")
        .get(wonStage.id, from, to)) as { n: number };
      won = Number(w.n);
    }

    // Where the range's new leads came from.
    const sourceRows = (await db
      .prepare(`
        SELECT source, COUNT(*) AS n FROM lead
        WHERE created_at >= ? AND created_at < ? AND merged_into IS NULL
        GROUP BY source
      `)
      .all(from, to)) as { source: string | null; n: number }[];
    const sourceMap = new Map<string, { name: string | null; count: number }>();
    for (const r of sourceRows) {
      const id = r.source === null ? "\u0000" : r.source.toLowerCase();
      const hit = sourceMap.get(id) ?? { name: r.source, count: 0 };
      hit.count += Number(r.n);
      sourceMap.set(id, hit);
    }
    const sources = [...sourceMap.values()].sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)));

    const originRows = (await db
      .prepare(`
        SELECT created_via AS via, COUNT(*) AS n FROM lead
        WHERE created_at >= ? AND created_at < ? AND merged_into IS NULL
        GROUP BY created_via
      `)
      .all(from, to)) as { via: string | null; n: number }[];
    const originCounts = new Map<Origin, number>(ORIGINS.map((o) => [o, 0]));
    for (const r of originRows) {
      const key: Origin = (ORIGINS as string[]).includes(r.via ?? "") && r.via !== "other" ? (r.via as Origin) : "other";
      originCounts.set(key, (originCounts.get(key) ?? 0) + Number(r.n));
    }

    const newLeads = sum("newLeads");

    // AI usage (kept in the control database, per local day) and this month's credits.
    const accountId = currentAccountId();
    const aiByDay = await aiUsageByDay(app.control, accountId, dayKeys[0]!, dayKeys[dayKeys.length - 1]!);
    const aiSettings = (await db.prepare("SELECT mode FROM ai_settings WHERE id = 1").get()) as { mode?: string } | undefined;
    const credits = await creditStatus(app.control, accountId, timeZone, now);
    const aiDaily = dayKeys.map((k) => ({ date: k, replies: aiByDay.get(k) ?? 0 }));

    return reply.code(200).send({
      range: {
        days,
        timezone: timeZone,
        from: new Date(from).toISOString(),
        to: new Date(now).toISOString(),
      },
      totals: {
        newLeads,
        newLeadsPrev: Number(prevLeads?.n ?? 0),
        activeLeads,
        sent: sum("sent"),
        sentPrev: Number(prevMsgs?.sent ?? 0),
        received: sum("received"),
        receivedPrev: Number(prevMsgs?.received ?? 0),
        contacted,
        replied,
        replyRate: pct(replied, contacted),
        won,
        wonRate: won === null ? null : pct(won, newLeads),
        wonStageName: wonStage?.name ?? null,
      },
      daily: dailyRows,
      stages: stages.map((s) => ({ id: s.id, name: s.name, count: Number(s.count) })),
      sources,
      origins: ORIGINS.map((o) => ({ via: o, count: originCounts.get(o) ?? 0 })),
      ai: {
        mode: aiSettings?.mode ?? "off",
        replies: aiDaily.reduce((n, d) => n + d.replies, 0),
        daily: aiDaily,
        credits,
      },
    });
  });
};
