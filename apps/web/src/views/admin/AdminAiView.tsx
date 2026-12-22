import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "../../api.js";
import { useSession } from "../../session.js";
import { useRouter } from "../../router.js";
import { apiErrorText, formatDateTime } from "../../format.js";
import type { AiProviderSettings, AiUsageReport } from "../../types.js";
import { useToasts, ToastStack } from "../../components/Toast.js";
import { ErrorBox, NotAuthorized, PageLoading, cardClass, fieldClass } from "../../components/BillingParts.js";
import { ChartCard, ChartTable, ColumnChart, StatTile, dayLabel, fmt } from "../../components/charts.js";

export function AdminAiView() {
  const { me } = useSession();
  if (!me) return <PageLoading />;
  if (me.role !== "superadmin") return <NotAuthorized />;
  return <AdminAi />;
}

const PRESETS = [
  { label: "xAI (Grok)", url: "https://api.x.ai/v1", model: "grok-4.7" },
  { label: "OpenAI", url: "https://api.openai.com/v1", model: "gpt-4.1-mini" },
];

function AdminAi() {
  const { navigate } = useRouter();
  const { toasts, push, dismiss } = useToasts();
  const [provider, setProvider] = useState<AiProviderSettings | null>(null);
  const [usage, setUsage] = useState<AiUsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [maxTokens, setMaxTokens] = useState("400");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const apply = (p: AiProviderSettings) => {
    setProvider(p);
    setBaseUrl(p.providerBaseUrl);
    setModel(p.model);
    setMaxTokens(String(p.maxCompletionTokens));
    setApiKey("");
  };

  const load = useCallback(async () => {
    try {
      const [p, u] = await Promise.all([
        apiRequest<{ provider: AiProviderSettings }>("/api/v1/admin/ai"),
        apiRequest<AiUsageReport>("/api/v1/admin/ai/usage"),
      ]);
      apply(p.provider);
      setUsage(u);
      setError(null);
    } catch (err) {
      setError(apiErrorText(err, "Could not load AI settings."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (body: Record<string, unknown>, done: string) => {
    setSaving(true);
    try {
      const res = await apiRequest<{ provider: AiProviderSettings }>("/api/v1/admin/ai", { method: "PUT", body: JSON.stringify(body) });
      apply(res.provider);
      push("success", done);
    } catch (err) {
      push("error", apiErrorText(err, "Could not save."));
    } finally {
      setSaving(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number(maxTokens);
    if (!Number.isInteger(n) || n < 16 || n > 8000) {
      push("error", "Max reply length must be 16–8000 tokens.");
      return;
    }
    void save(
      {
        providerBaseUrl: baseUrl.trim(),
        model: model.trim(),
        maxCompletionTokens: n,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      },
      "AI provider saved. Every client desk uses it from now on."
    );
  };

  const test = async () => {
    setTesting(true);
    try {
      const res = await apiRequest<{ ok: boolean; model: string; ms: number }>("/api/v1/admin/ai/probe", { method: "POST" });
      push("success", `Connected to ${res.model} in ${fmt(res.ms)} ms.`);
    } catch (err) {
      push("error", apiErrorText(err, "The provider did not answer."));
    } finally {
      setTesting(false);
    }
  };

  if (!provider && error) {
    return (
      <div className="view-container animate-fade-in space-y-4">
        <ErrorBox onRetry={() => void load()}>{error}</ErrorBox>
      </div>
    );
  }
  if (!provider || !usage) return <PageLoading text="Loading AI…" />;

  const total = usage.daily.reduce((n, d) => n + d.replies, 0);
  const monthTotal = usage.clients.reduce((n, c) => n + c.replies, 0);
  const activeClients = usage.clients.filter((c) => c.replies > 0).length;
  const atLimit = usage.clients.filter((c) => !c.unlimited && c.limit !== null && c.limit > 0 && c.used >= c.limit).length;

  return (
    <div className="view-container animate-fade-in space-y-6">
      <ToastStack toasts={toasts} onDismiss={dismiss} />
      <div className="view-header">
        <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">AI</h1>
        <p className="text-base text-slate-500 dark:text-slate-400 mt-1 mb-0">
          The AI provider every client desk uses, and how many AI replies each client used. Clients get AI replies from their
          plan's monthly credits — set those on the Plans page.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile label="Provider" value={provider.apiKeySet ? "Ready" : "Not set"} detail={provider.apiKeySet ? provider.model : "Add an API key below"} />
        <StatTile label="AI replies this month" value={fmt(monthTotal)} detail={`${fmt(total)} in the last 30 days`} />
        <StatTile label="Clients using AI" value={fmt(activeClients)} detail={`of ${fmt(usage.clients.length)} clients`} />
        <StatTile label="Out of credits" value={fmt(atLimit)} detail="Used all replies this month" />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-5">
        <section className={`${cardClass} !p-6 space-y-4 xl:col-span-2`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-lg font-bold text-slate-900 dark:text-white">Provider</h2>
            <span className={`badge ${provider.apiKeySet ? "badge-success" : "badge-warning"}`}>
              {provider.apiKeySet ? `Key ending ${provider.apiKeyLast4 ?? "••••"}` : "No API key"}
            </span>
          </div>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => {
                    setBaseUrl(p.url);
                    setModel(p.model);
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <label className={fieldClass}>
              API base URL
              <input type="url" required value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className="font-mono text-sm" />
            </label>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className={fieldClass}>
                Model
                <input type="text" required value={model} onChange={(e) => setModel(e.target.value)} className="font-mono text-sm" />
              </label>
              <label className={fieldClass}>
                Max reply length (tokens)
                <input type="number" min={16} max={8000} step={1} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
              </label>
            </div>
            <label className={fieldClass}>
              {provider.apiKeySet ? "Replace API key" : "API key"}
              <input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={provider.apiKeySet ? "Leave empty to keep the current key" : "Paste the key"}
              />
              <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                Stored encrypted. It is never shown again or sent to the browser.
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                {saving ? "Saving…" : "Save provider"}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" disabled={testing || !provider.apiKeySet} onClick={() => void test()}>
                {testing ? "Testing…" : "Test connection"}
              </button>
              {provider.apiKeySet && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm sm:ml-auto"
                  disabled={saving}
                  onClick={() => void save({ apiKey: "" }, "API key removed. AI replies stop for clients until a key is added.")}
                >
                  Remove key
                </button>
              )}
            </div>
            <p className="m-0 text-xs text-slate-500 dark:text-slate-400">Last changed {formatDateTime(provider.updatedAt)}</p>
          </form>
        </section>

        <ChartCard
          className="xl:col-span-3"
          title="AI replies per day, all clients"
          subtitle={`${fmt(total)} in the last 30 days`}
          table={
            <ChartTable
              head={["Day", "AI replies"]}
              rows={usage.daily.slice().reverse().map((d) => [dayLabel(d.date, true), d.replies])}
              height={260}
            />
          }
        >
          <ColumnChart seriesName="AI replies" color="var(--viz-3)" data={usage.daily.map((d) => ({ date: d.date, value: d.replies }))} height={260} />
        </ChartCard>
      </div>

      <section className={`${cardClass} !p-0 overflow-hidden`}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <h2 className="m-0 text-lg font-bold text-slate-900 dark:text-white">Usage by client · {usage.month}</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">Credits reset on the 1st of each month</span>
        </div>
        {usage.clients.length === 0 ? (
          <p className="m-0 px-6 py-8 text-center text-sm text-slate-500 dark:text-slate-400">No clients yet.</p>
        ) : (
          <div className="max-h-[480px] overflow-auto crm-scroll">
            <table className="sticky-head w-full text-left text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th className="whitespace-nowrap px-6 py-3 font-bold">Client</th>
                  <th className="whitespace-nowrap px-4 py-3 font-bold">Plan</th>
                  <th className="whitespace-nowrap px-4 py-3 font-bold">Used / allowance</th>
                  <th className="w-[30%] px-6 py-3 font-bold">
                    <span className="sr-only">Usage meter</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {usage.clients.map((c) => {
                  const pct = c.unlimited || !c.limit ? 0 : Math.min(100, Math.round((c.used / c.limit) * 100));
                  return (
                    <tr
                      key={c.id}
                      className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                      onClick={() => navigate(`/admin/clients/${encodeURIComponent(c.id)}`)}
                    >
                      <td className="max-w-[16rem] truncate px-6 py-3 font-semibold text-slate-900 dark:text-white" title={c.name}>
                        {c.name}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-600 dark:text-slate-300">{c.planName ?? "No plan"}</td>
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums text-slate-900 dark:text-white">
                        {fmt(c.used)} / {c.unlimited ? "Unlimited" : fmt(c.limit ?? 0)}
                        {c.replies !== c.used && (
                          <span className="ml-1 text-xs text-slate-500 dark:text-slate-400">({fmt(c.replies - c.used)} on own key)</span>
                        )}
                      </td>
                      <td className="px-6 py-3">
                        {c.unlimited ? (
                          <span className="text-xs text-emerald-600 dark:text-emerald-400">No limit</span>
                        ) : (
                          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                            <div
                              className={`h-full rounded-full ${pct >= 100 ? "bg-rose-500" : pct >= 80 ? "bg-amber-500" : "bg-indigo-500"}`}
                              style={{ width: `${c.limit ? pct : 0}%` }}
                            />
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
