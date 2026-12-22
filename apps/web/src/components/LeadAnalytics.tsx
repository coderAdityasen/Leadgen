import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../api.js";
import {
  BarList,
  ChartCard,
  ChartTable,
  ColumnChart,
  LegendItem,
  LineChart,
  SegmentedBar,
  StatTile,
  changePct,
  dayLabel,
  fmt,
} from "./charts.js";
import { CreditMeter } from "./CreditMeter.js";
import type { CreditStatus } from "../types.js";

/** Shape of GET /api/v1/reports/overview (apps/server/src/routes/reports.ts). */
interface Overview {
  range: { days: number; timezone: string; from: string; to: string };
  totals: {
    newLeads: number;
    newLeadsPrev: number;
    activeLeads: number;
    sent: number;
    sentPrev: number;
    received: number;
    receivedPrev: number;
    contacted: number;
    replied: number;
    replyRate: number | null;
    won: number | null;
    wonRate: number | null;
    wonStageName: string | null;
  };
  daily: { date: string; newLeads: number; sent: number; received: number }[];
  stages: { id: string; name: string; count: number }[];
  sources: { name: string | null; count: number }[];
  origins: { via: "inbound" | "manual" | "import" | "extension" | "other"; count: number }[];
  ai?: { mode: "off" | "approve" | "auto"; replies: number; daily: { date: string; replies: number }[]; credits: CreditStatus };
}

const AI_MODE: Record<string, string> = { off: "AI replies are off", approve: "AI drafts, you approve", auto: "AI replies automatically" };

const RANGES = [7, 30, 90] as const;
type Range = (typeof RANGES)[number];
const RANGE_KEY = "leaddesk.dashboard.days";

function readRange(): Range {
  try {
    const v = Number(localStorage.getItem(RANGE_KEY));
    return (RANGES as readonly number[]).includes(v) ? (v as Range) : 30;
  } catch {
    return 30;
  }
}

/** Fixed colour per origin, so a colour always means the same thing whatever the range. */
const ORIGIN: Record<Overview["origins"][number]["via"], { label: string; color: string }> = {
  inbound: { label: "Messaged you first", color: "var(--viz-1)" },
  manual: { label: "Added by hand", color: "var(--viz-2)" },
  import: { label: "CSV import", color: "var(--viz-3)" },
  extension: { label: "Side panel", color: "var(--viz-4)" },
  other: { label: "Other", color: "var(--viz-other)" },
};

const CHART_H = 220;

function Placeholder({ height }: { height: number }) {
  return <div className="rounded-lg bg-slate-100 dark:bg-slate-800/60 animate-pulse" style={{ height }} />;
}

export function LeadAnalytics({ onOpen }: { onOpen: (to: string) => void }) {
  const [days, setDays] = useState<Range>(readRange);
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    apiRequest<Overview>(`/api/v1/reports/overview?days=${days}`)
      .then((r) => {
        if (mine === seq.current) setData(r);
      })
      .catch((e: { message?: string }) => {
        if (mine === seq.current) setError(e?.message || "Could not load the numbers.");
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [days, attempt]);

  const pick = (d: Range) => {
    setDays(d);
    try {
      localStorage.setItem(RANGE_KEY, String(d));
    } catch {
      // storage unavailable: the choice lasts for this visit only
    }
  };

  const period = `${days} days`;
  const dim = loading && data !== null; // refetch: keep the old picture, faded
  const t = data?.totals;

  return (
    <section aria-labelledby="lead-analytics-title" className="space-y-4">
      {/* One row of filters, above everything it scopes */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="lead-analytics-title" className="m-0 text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            Lead analytics
          </h2>
          <p className="m-0 mt-0.5 text-sm text-slate-500 dark:text-slate-400">
            New leads, conversations and where your leads come from
            {data ? ` · days in ${data.range.timezone}` : ""}.
          </p>
        </div>
        <div role="group" aria-label="Date range" className="inline-flex rounded-xl border border-slate-200 bg-white p-1 shadow-xs dark:border-slate-700 dark:bg-slate-900">
          {RANGES.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={days === d}
              onClick={() => pick(d)}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                days === d
                  ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300"
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              Last {d} days
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          <span>{error}</span>
          <button type="button" className="btn btn-danger btn-xs" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {/* Headline numbers */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
        <StatTile
          label="New leads"
          value={t ? fmt(t.newLeads) : "—"}
          detail={t ? `${fmt(t.activeLeads)} on the board right now` : "\u00a0"}
          delta={t ? { pct: changePct(t.newLeads, t.newLeadsPrev), better: "up", period } : null}
          dim={dim}
        />
        <StatTile
          label="Reply rate"
          value={t ? (t.replyRate === null ? "—" : `${fmt(t.replyRate)}%`) : "—"}
          detail={
            t
              ? t.contacted > 0
                ? `${fmt(t.replied)} of ${fmt(t.contacted)} messaged leads replied`
                : "No messages sent in this period"
              : "\u00a0"
          }
          dim={dim}
        />
        <StatTile
          label="Messages sent"
          value={t ? fmt(t.sent) : "—"}
          detail={t ? `${fmt(t.received)} received from leads` : "\u00a0"}
          delta={t ? { pct: changePct(t.sent, t.sentPrev), better: "up", period } : null}
          dim={dim}
        />
        <StatTile
          label="Won"
          value={t ? (t.won === null ? "—" : fmt(t.won)) : "—"}
          detail={
            t
              ? t.won === null
                ? "Name a stage “Won” to track wins"
                : `${t.wonRate === null ? "—" : `${fmt(t.wonRate)}%`} of new leads are in “${t.wonStageName}”`
              : "\u00a0"
          }
          dim={dim}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <ChartCard
          className="lg:col-span-2"
          title="New leads per day"
          subtitle={t ? `${fmt(t.newLeads)} in the last ${period}` : `Last ${period}`}
          dim={dim}
          table={
            <ChartTable
              head={["Day", "New leads"]}
              rows={(data?.daily ?? []).slice().reverse().map((d) => [dayLabel(d.date, true), d.newLeads])}
              height={CHART_H}
            />
          }
        >
          {data ? (
            <ColumnChart seriesName="New leads" data={data.daily.map((d) => ({ date: d.date, value: d.newLeads }))} height={CHART_H} />
          ) : (
            <Placeholder height={CHART_H} />
          )}
        </ChartCard>

        <ChartCard
          title="Pipeline right now"
          subtitle={t ? `${fmt(t.activeLeads)} leads on the board, by stage` : "Leads on the board, by stage"}
          dim={dim}
          table={<ChartTable head={["Stage", "Leads"]} rows={(data?.stages ?? []).map((s) => [s.name, s.count])} height={CHART_H} />}
        >
          {data ? (
            <BarList
              height={CHART_H}
              empty="No leads on the board yet."
              rows={data.stages.map((s) => ({ key: s.id, label: s.name, value: s.count, onClick: () => onOpen("/leads") }))}
            />
          ) : (
            <Placeholder height={CHART_H} />
          )}
        </ChartCard>

        <ChartCard
          className="lg:col-span-2"
          title="Conversations per day"
          subtitle="Messages you sent and messages leads sent you"
          dim={dim}
          legend={
            t && (
              <div className="flex flex-wrap gap-x-5 gap-y-1">
                <LegendItem line color="var(--viz-1)" label="Sent" value={fmt(t.sent)} />
                <LegendItem line color="var(--viz-2)" label="Received" value={fmt(t.received)} />
              </div>
            )
          }
          table={
            <ChartTable
              head={["Day", "Sent", "Received"]}
              rows={(data?.daily ?? []).slice().reverse().map((d) => [dayLabel(d.date, true), d.sent, d.received])}
              height={CHART_H}
            />
          }
        >
          {data ? (
            <LineChart
              height={CHART_H}
              dates={data.daily.map((d) => d.date)}
              series={[
                { key: "sent", name: "Sent", color: "var(--viz-1)", values: data.daily.map((d) => d.sent) },
                { key: "received", name: "Received", color: "var(--viz-2)", values: data.daily.map((d) => d.received) },
              ]}
            />
          ) : (
            <Placeholder height={CHART_H} />
          )}
        </ChartCard>

        <ChartCard
          title="Lead sources"
          subtitle="How new leads arrived"
          dim={dim}
          table={
            <ChartTable
              head={["Origin / source", "Leads"]}
              rows={[
                ...(data?.origins ?? []).map((o) => [ORIGIN[o.via].label, o.count] as (string | number)[]),
                ...(data?.sources ?? []).map((s) => [`Source: ${s.name ?? "Not set"}`, s.count] as (string | number)[]),
              ]}
              height={CHART_H}
            />
          }
        >
          {data ? (
            <div className="space-y-4">
              <SegmentedBar
                parts={data.origins
                  .filter((o) => o.via !== "other" || o.count > 0)
                  .map((o) => ({ key: o.via, label: ORIGIN[o.via].label, value: o.count, color: ORIGIN[o.via].color }))}
              />
              <div>
                <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">By source</div>
                <BarList
                  height={112}
                  empty="No new leads in this period."
                  rows={data.sources.map((s) => ({ key: s.name ?? "\u0000none", label: s.name ?? "Not set", value: s.count }))}
                />
              </div>
            </div>
          ) : (
            <Placeholder height={CHART_H} />
          )}
        </ChartCard>

        <ChartCard
          className="lg:col-span-2"
          title="AI replies per day"
          subtitle={data?.ai ? `${fmt(data.ai.replies)} replies drafted by AI in the last ${period}` : `Last ${period}`}
          dim={dim}
          table={
            <ChartTable
              head={["Day", "AI replies"]}
              rows={(data?.ai?.daily ?? []).slice().reverse().map((d) => [dayLabel(d.date, true), d.replies])}
              height={CHART_H}
            />
          }
        >
          {data?.ai ? (
            <ColumnChart
              seriesName="AI replies"
              color="var(--viz-3)"
              data={data.ai.daily.map((d) => ({ date: d.date, value: d.replies }))}
              height={CHART_H}
            />
          ) : (
            <Placeholder height={CHART_H} />
          )}
        </ChartCard>

        <section className="flex min-w-0 flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <header>
            <h3 className="m-0 text-[15px] font-bold text-slate-900 dark:text-white">Your AI usage</h3>
            <p className="m-0 mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {data?.ai ? AI_MODE[data.ai.mode] ?? "AI" : "This month's AI replies against your plan"}
            </p>
          </header>
          {data?.ai ? (
            <>
              <CreditMeter credits={data.ai.credits} />
              <dl className="m-0 grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
                  <dt className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">This month</dt>
                  <dd className="m-0 mt-1 text-xl font-extrabold text-slate-900 dark:text-white">{fmt(data.ai.credits.replies)}</dd>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
                  <dt className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Left</dt>
                  <dd className="m-0 mt-1 text-xl font-extrabold text-slate-900 dark:text-white">
                    {data.ai.credits.unlimited ? "∞" : fmt(data.ai.credits.remaining ?? 0)}
                  </dd>
                </div>
              </dl>
              <div className="mt-auto flex flex-wrap gap-2">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpen("/ai")}>
                  AI settings
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpen("/billing")}>
                  Plans &amp; billing
                </button>
              </div>
            </>
          ) : (
            <Placeholder height={160} />
          )}
        </section>
      </div>
    </section>
  );
}
