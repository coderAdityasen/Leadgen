/**
 * Small, dependency-free charts for the dashboard (SVG + HTML).
 *
 * Specs: bars at most 24px wide with a 4px rounded data-end and a square baseline, 2px lines,
 * 8px end dots with a 2px surface ring, hairline solid gridlines, one y-axis, values in text
 * colours (never the series colour), a hover tooltip, and a table view for every chart.
 * Colours come from the --viz-* tokens in theme.css.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

/* ---------- formatting ---------- */

const nf = new Intl.NumberFormat();
export const fmt = (n: number) => nf.format(n);

function fmtAxis(n: number, max: number): string {
  if (max >= 10_000) return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
  return nf.format(n);
}

/** "2026-12-22" -> "22 Dec" (the key is already a local calendar day, so format it as UTC). */
export function dayLabel(key: string, long = false): string {
  const d = new Date(`${key}T00:00:00Z`);
  if (isNaN(d.getTime())) return key;
  return d.toLocaleDateString(undefined, long
    ? { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }
    : { day: "numeric", month: "short", timeZone: "UTC" });
}

/** Round axis ticks: 0 .. niceMax in 3-5 steps. */
function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow);
  const intStep = Math.max(1, Math.ceil(step)); // counts: whole numbers only
  const ticks: number[] = [];
  for (let v = 0; v < max + intStep; v += intStep) {
    ticks.push(v);
    if (v >= max) break;
  }
  return ticks;
}

/* ---------- layout helpers ---------- */

function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Bar path: square at the baseline, rounded data-end. */
function columnPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/* ---------- card & shared chrome ---------- */

export type ChartView = "chart" | "table";

export function ChartCard({
  title,
  subtitle,
  legend,
  children,
  table,
  className = "",
  dim = false,
}: {
  title: string;
  subtitle?: ReactNode;
  legend?: ReactNode;
  /** The chart itself. */
  children: ReactNode;
  /** The same numbers as a table (shown on demand). */
  table: ReactNode;
  className?: string;
  /** True while newer data loads: keep the old picture, faded. */
  dim?: boolean;
}) {
  const [view, setView] = useState<ChartView>("chart");
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className={`flex flex-col min-w-0 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm p-5 ${className}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 mb-3">
        <div className="min-w-0">
          <h3 id={titleId} className="m-0 text-[15px] font-bold text-slate-900 dark:text-white">{title}</h3>
          {subtitle && <p className="m-0 mt-0.5 text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>}
        </div>
        <div role="group" aria-label={`${title}: show as`} className="inline-flex shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 text-[11px] font-semibold">
          {(["chart", "table"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={`px-2 py-0.5 rounded-md capitalize transition-colors ${
                view === v
                  ? "bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-white"
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              {v}
            </button>
          ))}
        </div>
      </header>
      {legend && view === "chart" && <div className="mb-2">{legend}</div>}
      <div className={`flex-1 min-h-0 transition-opacity duration-200 ${dim ? "opacity-50" : ""}`}>
        {view === "chart" ? children : table}
      </div>
    </section>
  );
}

/** A table view that keeps the chart's height and scrolls inside it. */
export function ChartTable({ head, rows, height }: { head: string[]; rows: (string | number)[][]; height: number }) {
  return (
    <div className="overflow-auto crm-scroll rounded-lg border border-slate-100 dark:border-slate-800" style={{ height }}>
      <table className="sticky-head w-full text-left text-xs">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={h} className={`px-3 py-2 font-semibold text-slate-500 dark:text-slate-400 ${i > 0 ? "text-right" : ""}`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map((r, ri) => (
            <tr key={ri}>
              {r.map((c, ci) => (
                <td key={ci} className={`px-3 py-1.5 text-slate-700 dark:text-slate-200 ${ci > 0 ? "text-right tabular-nums" : ""}`}>
                  {typeof c === "number" ? fmt(c) : c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function LegendItem({ color, label, value, line = false }: { color: string; label: string; value?: string; line?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
      <span aria-hidden className={line ? "w-3.5 h-0.5 rounded-full" : "w-2.5 h-2.5 rounded-[3px]"} style={{ background: color }} />
      {label}
      {value !== undefined && <strong className="font-semibold text-slate-900 dark:text-white">{value}</strong>}
    </span>
  );
}

function Tooltip({ x, y, width, children }: { x: number; y: number; width: number; children: ReactNode }) {
  // Keep the box inside the chart: flip to the left of the pointer near the right edge.
  const flip = x > width - 150;
  return (
    <div
      role="presentation"
      className="pointer-events-none absolute z-10 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg px-2.5 py-1.5 text-xs whitespace-nowrap"
      style={{ left: flip ? undefined : x + 12, right: flip ? width - x + 12 : undefined, top: Math.max(0, y - 8) }}
    >
      {children}
    </div>
  );
}

const M = { top: 14, right: 10, bottom: 24, left: 36 };

/** X positions of the day labels to print: about one per 70px, always including the last day. */
function labelIndexes(n: number, plotW: number): Set<number> {
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 70))));
  const set = new Set<number>();
  for (let i = n - 1; i >= 0; i -= every) set.add(i);
  return set;
}

function Axes({ ticks, yOf, plotW, max }: { ticks: number[]; yOf: (v: number) => number; plotW: number; max: number }) {
  return (
    <g>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={M.left} x2={M.left + plotW} y1={yOf(t)} y2={yOf(t)} stroke={t === 0 ? "var(--viz-axis)" : "var(--viz-grid)"} strokeWidth={1} shapeRendering="crispEdges" />
          <text x={M.left - 8} y={yOf(t)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--viz-ink-2)" className="tabular-nums">
            {fmtAxis(t, max)}
          </text>
        </g>
      ))}
    </g>
  );
}

/* ---------- column chart (one series over days) ---------- */

export interface DayPoint {
  date: string;
  value: number;
}

export function ColumnChart({
  data,
  height = 220,
  color = "var(--viz-1)",
  seriesName,
}: {
  data: DayPoint[];
  height?: number;
  color?: string;
  seriesName: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(0, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const max = Math.max(0, ...data.map((d) => d.value));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const yOf = (v: number) => M.top + plotH - (v / top) * plotH;
  const band = data.length ? plotW / data.length : 0;
  const barW = Math.max(1, Math.min(24, band - 2, band * 0.72));
  const labels = useMemo(() => labelIndexes(data.length, plotW), [data.length, plotW]);
  const peak = data.reduce((best, d, i) => (d.value > (data[best]?.value ?? -1) ? i : best), 0);

  return (
    <div ref={ref} className="relative" style={{ height }} onPointerLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${seriesName} per day`}>
          <Axes ticks={ticks} yOf={yOf} plotW={plotW} max={top} />
          {data.map((d, i) => {
            const x = M.left + i * band + (band - barW) / 2;
            const h = Math.max(0, yOf(0) - yOf(d.value));
            return (
              <g key={d.date}>
                {d.value > 0 && (
                  <path d={columnPath(x, yOf(d.value), barW, h)} fill={color} opacity={hover === null || hover === i ? 1 : 0.55} />
                )}
                {labels.has(i) && (
                  <text x={M.left + i * band + band / 2} y={height - 6} textAnchor="middle" fontSize={11} fill="var(--viz-ink-2)">
                    {dayLabel(d.date)}
                  </text>
                )}
                {/* hit target: the whole band, taller than the bar */}
                <rect x={M.left + i * band} y={M.top} width={band} height={plotH} fill="transparent" onPointerEnter={() => setHover(i)} />
              </g>
            );
          })}
          {max > 0 && data[peak] && (
            <text
              x={M.left + peak * band + band / 2}
              y={yOf(data[peak]!.value) - 5}
              textAnchor="middle"
              fontSize={11}
              fontWeight={600}
              fill="var(--viz-ink)"
              className="tabular-nums"
            >
              {fmt(data[peak]!.value)}
            </text>
          )}
        </svg>
      )}
      {hover !== null && data[hover] && (
        <Tooltip x={M.left + hover * band + band / 2} y={yOf(data[hover]!.value)} width={width}>
          <div className="text-sm font-bold text-slate-900 dark:text-white tabular-nums">{fmt(data[hover]!.value)}</div>
          <div className="text-slate-500 dark:text-slate-400">{seriesName} · {dayLabel(data[hover]!.date, true)}</div>
        </Tooltip>
      )}
    </div>
  );
}

/* ---------- line chart (a few series over days) ---------- */

export interface LineSeries {
  key: string;
  name: string;
  color: string;
  values: number[];
}

export function LineChart({ dates, series, height = 220 }: { dates: string[]; series: LineSeries[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(0, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const max = Math.max(0, ...series.flatMap((s) => s.values));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const yOf = (v: number) => M.top + plotH - (v / top) * plotH;
  const n = dates.length;
  const xOf = (i: number) => M.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const labels = useMemo(() => labelIndexes(n, plotW), [n, plotW]);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const rel = e.clientX - box.left;
    const i = n <= 1 ? 0 : Math.round((rel / Math.max(1, box.width)) * (n - 1));
    setHover(Math.min(n - 1, Math.max(0, i)));
  };

  return (
    <div ref={ref} className="relative" style={{ height }} onPointerLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${series.map((s) => s.name).join(" and ")} per day`}>
          <Axes ticks={ticks} yOf={yOf} plotW={plotW} max={top} />
          {dates.map((d, i) =>
            labels.has(i) ? (
              <text key={d} x={xOf(i)} y={height - 6} textAnchor={i === n - 1 ? "end" : "middle"} fontSize={11} fill="var(--viz-ink-2)">
                {dayLabel(d)}
              </text>
            ) : null
          )}
          {hover !== null && (
            <line x1={xOf(hover)} x2={xOf(hover)} y1={M.top} y2={M.top + plotH} stroke="var(--viz-axis)" strokeWidth={1} shapeRendering="crispEdges" />
          )}
          {series.map((s) => (
            <polyline
              key={s.key}
              points={s.values.map((v, i) => `${xOf(i)},${yOf(v)}`).join(" ")}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {series.map((s) => {
            const i = hover ?? n - 1;
            const v = s.values[i];
            if (v === undefined) return null;
            return <circle key={s.key} cx={xOf(i)} cy={yOf(v)} r={4} fill={s.color} stroke="var(--viz-surface)" strokeWidth={2} />;
          })}
          <rect x={M.left} y={M.top} width={plotW} height={plotH} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} />
        </svg>
      )}
      {hover !== null && dates[hover] && (
        <Tooltip x={xOf(hover)} y={M.top} width={width}>
          <div className="font-semibold text-slate-500 dark:text-slate-400 mb-0.5">{dayLabel(dates[hover]!, true)}</div>
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-2">
              <span aria-hidden className="w-3 h-0.5 rounded-full" style={{ background: s.color }} />
              <strong className="text-sm text-slate-900 dark:text-white tabular-nums">{fmt(s.values[hover] ?? 0)}</strong>
              <span className="text-slate-500 dark:text-slate-400">{s.name}</span>
            </div>
          ))}
        </Tooltip>
      )}
    </div>
  );
}

/* ---------- horizontal bar list (ranked or ordered parts) ---------- */

export interface BarRow {
  key: string;
  label: string;
  value: number;
  /** Optional second line in the hover title. */
  hint?: string;
  onClick?: () => void;
}

export function BarList({ rows, color = "var(--viz-1)", height, empty }: { rows: BarRow[]; color?: string; height: number; empty: string }) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  if (rows.length === 0 || max === 0) {
    return (
      <div className="flex items-center justify-center text-center text-sm text-slate-400 dark:text-slate-500 px-4" style={{ height }}>
        {empty}
      </div>
    );
  }
  return (
    <ul className="m-0 p-0 list-none overflow-y-auto crm-scroll pr-1 space-y-1" style={{ maxHeight: height }}>
      {rows.map((r) => {
        const pctW = r.value > 0 ? Math.max(1.5, (r.value / max) * 100) : 0;
        const inner = (
          <>
            <span className="flex items-baseline justify-between gap-3 min-w-0">
              <span className="truncate text-[13px] text-slate-700 dark:text-slate-200" title={r.label}>{r.label}</span>
              <span className="shrink-0 text-[13px] font-semibold text-slate-900 dark:text-white tabular-nums">{fmt(r.value)}</span>
            </span>
            <span className="block h-2" aria-hidden>
              {pctW > 0 && <span className="block h-2 rounded-r-[4px]" style={{ width: `${pctW}%`, background: color }} />}
            </span>
          </>
        );
        return (
          <li key={r.key} title={r.hint}>
            {r.onClick ? (
              <button type="button" onClick={r.onClick} className="flex flex-col gap-1 w-full text-left rounded-md px-1.5 py-1 hover:bg-slate-50 dark:hover:bg-slate-800/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
                {inner}
              </button>
            ) : (
              <div className="flex flex-col gap-1 px-1.5 py-1">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* ---------- thin segmented bar (one whole split into a few parts) ---------- */

export interface Segment {
  key: string;
  label: string;
  value: number;
  color: string;
}

export function SegmentedBar({ parts }: { parts: Segment[] }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  const shown = parts.filter((p) => p.value > 0);
  return (
    <div className="space-y-2.5">
      <div className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-[4px] bg-slate-100 dark:bg-slate-800" role="img" aria-label={shown.map((p) => `${p.label} ${p.value}`).join(", ") || "No leads"}>
        {shown.map((p) => (
          <span key={p.key} title={`${p.label}: ${fmt(p.value)}`} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} />
        ))}
      </div>
      <ul className="m-0 p-0 list-none grid grid-cols-1 gap-y-1">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-2 text-xs min-w-0">
            <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ background: p.color }} />
            <span className="truncate text-slate-600 dark:text-slate-300">{p.label}</span>
            <span className="ml-auto font-semibold text-slate-900 dark:text-white tabular-nums">{fmt(p.value)}</span>
            <span className="w-9 text-right text-slate-400 tabular-nums">{total > 0 ? `${Math.round((p.value / total) * 100)}%` : "—"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- stat tile ---------- */

export function StatTile({
  label,
  value,
  detail,
  delta,
  dim = false,
}: {
  label: string;
  value: string;
  detail?: ReactNode;
  /** Change against the previous period: positive = up. null = nothing to compare with. */
  delta?: { pct: number | null; better: "up" | "down"; period: string } | null;
  dim?: boolean;
}) {
  let deltaNode: ReactNode = null;
  if (delta) {
    if (delta.pct === null) {
      deltaNode = <span className="text-slate-400">No data for the previous {delta.period}</span>;
    } else if (delta.pct === 0) {
      deltaNode = <span className="text-slate-500 dark:text-slate-400">Same as the previous {delta.period}</span>;
    } else {
      const up = delta.pct > 0;
      const good = up === (delta.better === "up");
      deltaNode = (
        <span style={{ color: good ? "var(--viz-up)" : "var(--viz-down)" }} className="font-semibold">
          <span aria-hidden>{up ? "▲" : "▼"}</span> {up ? "Up" : "Down"} {fmt(Math.abs(delta.pct))}%{" "}
          <span className="font-normal text-slate-500 dark:text-slate-400">vs previous {delta.period}</span>
        </span>
      );
    }
  }
  return (
    <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm p-5 min-w-0 transition-opacity duration-200 ${dim ? "opacity-50" : ""}`}>
      <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">{label}</div>
      <div className="mt-2 text-[32px] leading-none font-extrabold tracking-tight text-slate-900 dark:text-white">{value}</div>
      {detail && <div className="mt-2 text-xs text-slate-500 dark:text-slate-400 truncate">{detail}</div>}
      {deltaNode && <div className="mt-1 text-xs truncate">{deltaNode}</div>}
    </div>
  );
}

/** Percentage change; null when there is no previous value to compare with. */
export function changePct(now: number, before: number): number | null {
  if (before === 0) return now === 0 ? 0 : null;
  return Math.round(((now - before) / before) * 100);
}

