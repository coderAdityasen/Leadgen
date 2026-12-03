import { useEffect, useState } from "react";
import { apiRequest } from "../api.js";
import { errorText } from "../crmBoard.js";

/** Lead sources (grok/bug-fixing Phase 4): the editable Source list and the source report. */
interface SourceOption {
  id: string;
  name: string;
  position: number;
  leadCount: number;
}
interface ReportItem {
  source?: string | null;
  campaign?: string | null;
  total: number;
  replied: number;
  replyRate: number;
  won: number;
  wonRate: number;
  byStage: Record<string, number>;
}
interface Report {
  groupBy: "source" | "campaign";
  wonStageId: string | null;
  stages: { id: string; name: string }[];
  items: ReportItem[];
  totals: { total: number; won: number; wonRate: number };
}

const RANGES: [string, number | null][] = [
  ["Last 7 days", 7],
  ["Last 30 days", 30],
  ["Last 90 days", 90],
  ["All time", null],
];

export function SourcesView() {
  const [options, setOptions] = useState<SourceOption[]>([]);
  const [draft, setDraft] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [groupBy, setGroupBy] = useState<"source" | "campaign">("source");
  const [days, setDays] = useState<number | null>(30);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const loadOptions = async () => {
    const res = await apiRequest<{ items: SourceOption[] }>("/api/v1/lead-sources");
    setOptions(res.items);
    setDraft(res.items.map((o) => o.name).join("\n"));
  };

  useEffect(() => {
    loadOptions().catch((e) => setError(errorText(e)));
  }, []);

  useEffect(() => {
    const params = new URLSearchParams({ groupBy });
    if (days) params.set("from", new Date(Date.now() - days * 86400_000).toISOString());
    apiRequest<Report>(`/api/v1/reports/sources?${params.toString()}`)
      .then(setReport)
      .catch((e) => setError(errorText(e)));
  }, [groupBy, days]);

  const save = async () => {
    setError(null);
    try {
      await apiRequest("/api/v1/lead-sources", {
        method: "PUT",
        body: JSON.stringify({ items: draft.split("\n").map((l) => l.trim()).filter(Boolean) }),
      });
      await loadOptions();
      setSaved("Source list saved.");
      setTimeout(() => setSaved(null), 2500);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const label = (i: ReportItem) => (groupBy === "source" ? i.source : i.campaign) ?? "Unknown / not set";

  return (
    <div className="view-container animate-fade-in space-y-6">
      <div className="view-header">
        <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">Lead sources</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Where your leads come from, and which sources turn into admissions, patients or sales.
        </p>
      </div>
      {error && <div role="alert" className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-sm">{error}</div>}

      <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-bold m-0">Report</h2>
          <div className="flex gap-2">
            <select className="crm-ctl !w-auto" value={groupBy} onChange={(e) => setGroupBy(e.target.value as "source" | "campaign")} aria-label="Group by">
              <option value="source">By source</option>
              <option value="campaign">By campaign</option>
            </select>
            <select className="crm-ctl !w-auto" value={days ?? ""} onChange={(e) => setDays(e.target.value ? Number(e.target.value) : null)} aria-label="Date range">
              {RANGES.map(([l, d]) => (
                <option key={l} value={d ?? ""}>{l}</option>
              ))}
            </select>
          </div>
        </div>
        {report && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-2 pr-4">{groupBy === "source" ? "Source" : "Campaign"}</th>
                  <th className="py-2 pr-4">Leads</th>
                  <th className="py-2 pr-4">Replied</th>
                  {report.stages.map((s) => (
                    <th key={s.id} className="py-2 pr-4">{s.name}</th>
                  ))}
                  <th className="py-2 pr-4">Won %</th>
                </tr>
              </thead>
              <tbody>
                {report.items.length === 0 && (
                  <tr><td colSpan={report.stages.length + 4} className="py-6 text-center text-slate-400">No leads in this period.</td></tr>
                )}
                {report.items.map((i) => (
                  <tr key={label(i)} className="border-t border-slate-100 dark:border-slate-800">
                    <td className="py-2 pr-4 font-semibold">{label(i)}</td>
                    <td className="py-2 pr-4">{i.total}</td>
                    <td className="py-2 pr-4">{i.replied} <span className="text-slate-400">({i.replyRate}%)</span></td>
                    {report.stages.map((s) => (
                      <td key={s.id} className="py-2 pr-4">{i.byStage[s.id] ?? 0}</td>
                    ))}
                    <td className="py-2 pr-4 font-bold">{report.wonStageId ? `${i.wonRate}%` : "—"}</td>
                  </tr>
                ))}
              </tbody>
              {report.items.length > 0 && (
                <tfoot>
                  <tr className="border-t-2 border-slate-200 dark:border-slate-700 font-bold">
                    <td className="py-2 pr-4">Total</td>
                    <td className="py-2 pr-4">{report.totals.total}</td>
                    <td className="py-2 pr-4" colSpan={report.stages.length + 1} />
                    <td className="py-2 pr-4">{report.wonStageId ? `${report.totals.wonRate}%` : "—"}</td>
                  </tr>
                </tfoot>
              )}
            </table>
            {!report.wonStageId && (
              <p className="text-xs text-slate-500">Won % needs a stage named “Won”.</p>
            )}
          </div>
        )}
      </div>

      <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-3">
        <h2 className="text-lg font-bold m-0">Source list</h2>
        <p className="text-sm text-slate-500 dark:text-slate-400 m-0">
          One per line, in dropdown order. Removing a source keeps it on existing leads. Leads LeadDesk creates from
          WhatsApp get the default source set under Policy &amp; System.
        </p>
        <textarea rows={Math.max(6, options.length + 1)} value={draft} onChange={(e) => setDraft(e.target.value)} className="w-full font-mono text-sm" aria-label="Lead sources" />
        <div className="text-xs text-slate-500">
          {options.map((o) => `${o.name}: ${o.leadCount}`).join(" · ")}
        </div>
        <div className="flex items-center justify-end gap-3">
          {saved && <span className="text-sm text-emerald-600">{saved}</span>}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()}>Save sources</button>
        </div>
      </div>
    </div>
  );
}
