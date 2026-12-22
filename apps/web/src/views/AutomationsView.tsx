import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiRequest } from "../api.js";
import { errorText } from "../crmBoard.js";
import { Link } from "../router.js";
import { Toggle } from "../components/Toggle.js";
import { ToastStack, useToasts } from "../components/Toast.js";
import {
  CREATED_VIA_LABEL,
  DISABLED_REASON,
  TRIGGER_LABEL,
  describeRule,
  runText,
  type CreatedVia,
  type Names,
  type Rule,
  type RuleBody,
  type RunItem,
  type TriggerType,
} from "../automationRules.js";

/** Automation rules page (docs/grok-bug-fixing/AUTOMATION.md). */

interface Option {
  id: string;
  name: string;
  enabled?: boolean;
  stepCount?: number;
}
interface Template extends RuleBody {
  key: string;
}

const EMPTY_RULE: RuleBody = {
  name: "",
  trigger: { type: "lead_created" },
  conditions: {},
  actions: { moveStageId: null, enroll: null },
  runLimit: "once_per_lead",
};

export function AutomationsView() {
  const { toasts, push: toast, dismiss } = useToasts();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [paused, setPaused] = useState(false);
  const [actions24h, setActions24h] = useState(0);
  const [stages, setStages] = useState<Option[]>([]);
  const [sequences, setSequences] = useState<Option[]>([]);
  const [sources, setSources] = useState<string[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [editing, setEditing] = useState<{ id: string | null; body: RuleBody } | null>(null);
  const [backfill, setBackfill] = useState<{ rule: Rule; count: number; startsSequence: boolean; cap: number } | null>(null);
  const [runs, setRuns] = useState<RunItem[]>([]);
  const [runsCursor, setRunsCursor] = useState<string | null>(null);
  const [runFilter, setRunFilter] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  const names: Names = useMemo(
    () => ({
      stage: (id) => stages.find((s) => s.id === id)?.name ?? "(missing stage)",
      sequence: (id) => sequences.find((s) => s.id === id)?.name ?? "(missing sequence)",
    }),
    [stages, sequences]
  );

  const load = useCallback(async () => {
    try {
      const [r, st, sq, src, tp] = await Promise.all([
        apiRequest<{ items: Rule[]; paused: boolean; actionsLast24h: number }>("/api/v1/automation-rules"),
        apiRequest<{ items: Option[] }>("/api/v1/stages"),
        apiRequest<{ items: Option[] }>("/api/v1/sequences"),
        apiRequest<{ items: { name: string }[] }>("/api/v1/lead-sources").catch(() => ({ items: [] })),
        apiRequest<{ items: Template[] }>("/api/v1/automation-rules/templates"),
      ]);
      setRules(r.items);
      setPaused(r.paused);
      setActions24h(r.actionsLast24h);
      setStages(st.items);
      setSequences(sq.items);
      setSources(src.items.map((s) => s.name));
      setTemplates(tp.items);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const loadRuns = useCallback(async (append: boolean, cursor: string | null) => {
    const qs = new URLSearchParams({ limit: "30" });
    if (runFilter) qs.set("ruleId", runFilter);
    if (append && cursor) qs.set("cursor", cursor);
    const res = await apiRequest<{ items: RunItem[]; nextCursor: string | null }>(`/api/v1/automation-runs?${qs.toString()}`);
    setRuns((prev) => (append ? [...prev, ...res.items] : res.items));
    setRunsCursor(res.nextCursor);
  }, [runFilter]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    loadRuns(false, null).catch(() => {});
  }, [loadRuns]);

  const setRulePaused = async (p: boolean) => {
    try {
      await apiRequest("/api/v1/desk-policy", { method: "PUT", body: JSON.stringify({ automationRulesPaused: p }) });
      setPaused(p);
      toast("success", p ? "All automation rules paused." : "Automation rules are running again.");
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const toggle = async (r: Rule, on: boolean) => {
    try {
      await apiRequest(`/api/v1/automation-rules/${r.id}`, { method: "PATCH", body: JSON.stringify({ enabled: on }) });
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const move = async (idx: number, dir: -1 | 1) => {
    if (!rules) return;
    const ids = rules.map((r) => r.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j]!, ids[idx]!];
    try {
      const res = await apiRequest<{ items: Rule[] }>("/api/v1/automation-rules/reorder", { method: "POST", body: JSON.stringify({ ids }) });
      setRules(res.items);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const remove = async (r: Rule) => {
    if (!window.confirm(`Delete the rule “${r.name}”? Its history stays in the log.`)) return;
    try {
      await apiRequest(`/api/v1/automation-rules/${r.id}`, { method: "DELETE" });
      toast("success", "Rule deleted.");
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const offerBackfill = async (r: Rule, manual = false) => {
    if (!r.enabled || (r.trigger.type !== "lead_created" && r.trigger.type !== "stage_entered")) return;
    try {
      const p = await apiRequest<{ count: number; startsSequence: boolean; dailyAutomatedCap: number }>(`/api/v1/automation-rules/${r.id}/backfill-preview`);
      if (p.count > 0) setBackfill({ rule: r, count: p.count, startsSequence: p.startsSequence, cap: p.dailyAutomatedCap });
      else if (manual) toast("info", "No existing leads match this rule.");
    } catch {
      /* optional */
    }
  };

  const runBackfill = async () => {
    if (!backfill) return;
    try {
      const res = await apiRequest<{ queued: number }>(`/api/v1/automation-rules/${backfill.rule.id}/backfill`, { method: "POST", body: "{}" });
      toast("success", `Applying “${backfill.rule.name}” to ${res.queued} lead${res.queued === 1 ? "" : "s"}.`);
      setBackfill(null);
      window.setTimeout(() => {
        void load();
        void loadRuns(false, null);
      }, 1500);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const onSaved = async (rule: Rule, warnings: string[], isNew: boolean) => {
    setEditing(null);
    toast("success", isNew ? "Rule saved." : "Rule updated.");
    if (warnings.length) toast("info", warnings[0]!);
    await load();
    if (isNew) await offerBackfill(rule);
  };

  return (
    <div className="view-container animate-fade-in space-y-6">
      <ToastStack toasts={toasts} onDismiss={dismiss} />
      <div className="view-header flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white m-0">Automations</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Start the right sequence and keep stages up to date without opening the board.
            {rules && rules.length > 0 && ` ${rules.filter((r) => r.enabled).length} active · ${actions24h} actions in the last 24 hours.`}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void setRulePaused(!paused)}>
            {paused ? "Resume rules" : "Pause all rules"}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setEditing({ id: null, body: { ...EMPTY_RULE } })}>
            New rule
          </button>
        </div>
      </div>

      {error && <div role="alert" className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-sm">{error}</div>}
      {paused && (
        <div role="status" className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm dark:bg-amber-950/40 dark:border-amber-900 dark:text-amber-200">
          Rules are paused. Nothing below runs until you resume them.
        </div>
      )}

      {rules && rules.length > 0 && (
        <p className="text-xs text-slate-500 m-0">Rules are checked top to bottom. The first one that matches runs.</p>
      )}

      <div className="space-y-3">
        {rules?.map((r, i) => {
          const d = describeRule(r, names);
          const attention = !r.enabled && r.disabledReason;
          return (
            <div
              key={r.id}
              className={`card bg-white dark:bg-slate-900 border rounded-xl p-4 shadow-sm flex gap-3 ${
                attention ? "border-rose-300 dark:border-rose-800" : "border-slate-200 dark:border-slate-800"
              } ${r.enabled ? "" : "opacity-80"}`}
            >
              <div className="flex flex-col gap-1">
                <button type="button" className="btn btn-secondary btn-xs" aria-label={`Move ${r.name} up`} disabled={i === 0} onClick={() => void move(i, -1)}>↑</button>
                <button type="button" className="btn btn-secondary btn-xs" aria-label={`Move ${r.name} down`} disabled={i === rules.length - 1} onClick={() => void move(i, 1)}>↓</button>
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="m-0 text-base font-bold text-slate-900 dark:text-white truncate">{r.name}</h3>
                  <Toggle label={r.enabled ? "On" : "Off"} checked={r.enabled} boxed={false} onChange={(on) => void toggle(r, on)} />
                </div>
                <p className="m-0 mt-1 text-sm text-slate-700 dark:text-slate-300">
                  <strong>When</strong> {d.when.charAt(0).toLowerCase() + d.when.slice(1)}
                  {d.onlyIf && <> <strong>and</strong> {d.onlyIf}</>} → {d.then}.{" "}
                  <span className="text-slate-500">{r.runLimit === "once_per_lead" ? "Once per lead." : "Every time."}</span>
                </p>
                {attention && (
                  <p className="m-0 mt-1 text-xs font-semibold text-rose-600">Needs attention: {DISABLED_REASON[r.disabledReason!] ?? r.disabledReason}</p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <button type="button" className="hover:underline" onClick={() => setRunFilter(r.id)}>
                    Ran {r.stats7d?.applied ?? 0} times this week · {r.stats7d?.skipped ?? 0} skipped
                  </button>
                  <span className="flex-1" />
                  <button type="button" className="font-semibold text-indigo-600 hover:underline" onClick={() => setEditing({ id: r.id, body: r })}>Edit</button>
                  <button
                    type="button"
                    className="font-semibold text-indigo-600 hover:underline"
                    onClick={() => setEditing({ id: null, body: { ...r, name: `${r.name} (copy)` } })}
                  >
                    Duplicate
                  </button>
                  {(r.trigger.type === "lead_created" || r.trigger.type === "stage_entered") && r.enabled && (
                    <button type="button" className="font-semibold text-indigo-600 hover:underline" onClick={() => void offerBackfill(r, true)}>
                      Apply to existing leads
                    </button>
                  )}
                  <button type="button" className="font-semibold text-rose-600 hover:underline" onClick={() => void remove(r)}>Delete</button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {rules && rules.length === 0 && (
        <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
          <div>
            <h2 className="text-lg font-bold m-0">Start with a ready-made rule</h2>
            <p className="text-sm text-slate-500 m-0 mt-1">Pick one, check the stages and sequences, and save. Nothing runs until you save.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.map((t) => {
              const d = describeRule(t, names);
              return (
                <div key={t.key} className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 flex flex-col gap-2">
                  <strong className="text-sm">{t.name}</strong>
                  <span className="text-xs text-slate-600 dark:text-slate-400">
                    When {d.when.charAt(0).toLowerCase() + d.when.slice(1)}{d.onlyIf ? ` and ${d.onlyIf}` : ""} → {d.then}.
                  </span>
                  <button type="button" className="btn btn-secondary btn-xs self-start" onClick={() => setEditing({ id: null, body: t })}>
                    Use this
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="card bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold m-0">Run log</h2>
          <select className="crm-ctl !w-auto" value={runFilter} onChange={(e) => setRunFilter(e.target.value)} aria-label="Filter run log by rule">
            <option value="">All rules</option>
            {rules?.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        </div>
        {runs.length === 0 && <p className="text-sm text-slate-500 m-0">Nothing has run yet.</p>}
        {/* The log scrolls in its own box, so "Load more" never stretches the page. */}
        <ul className="m-0 p-0 list-none divide-y divide-slate-100 dark:divide-slate-800 max-h-[420px] overflow-y-auto crm-scroll pr-1">
          {runs.map((run) => (
            <li key={run.id} className="py-2 text-sm flex flex-wrap gap-x-3">
              <span className="text-xs text-slate-400 w-36 shrink-0">{new Date(run.at).toLocaleString()}</span>
              <Link href={`/leads/${run.leadId}`} className="font-semibold text-indigo-600 hover:underline">{run.leadName ?? run.leadId}</Link>
              <span className={`min-w-0 wrap-anywhere ${run.outcome === "skipped" ? "text-slate-500" : "text-slate-800 dark:text-slate-200"}`}>{runText(run, names)}</span>
            </li>
          ))}
        </ul>
        {runsCursor && (
          <button type="button" className="btn btn-secondary btn-xs" onClick={() => void loadRuns(true, runsCursor)}>Load more</button>
        )}
      </div>

      {editing && (
        <RuleEditor
          id={editing.id}
          initial={editing.body}
          stages={stages}
          sequences={sequences}
          sources={sources}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
        />
      )}

      {backfill && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-label="Apply to existing leads">
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-slate-900 p-6 shadow-xl space-y-4">
            <h2 className="m-0 text-lg font-bold">Apply to leads already waiting?</h2>
            <p className="m-0 text-sm text-slate-600 dark:text-slate-300">
              {backfill.count} lead{backfill.count === 1 ? "" : "s"} already match “{backfill.rule.name}”
              {backfill.rule.trigger.type === "lead_created" ? " (new in the last 7 days, never messaged)" : ""}. Apply it to them now?
              Messages still follow quiet hours and the daily limit.
            </p>
            {backfill.startsSequence && backfill.cap > 0 && backfill.count > backfill.cap && (
              <p className="m-0 text-sm font-semibold text-amber-700 dark:text-amber-300">
                At your limit of {backfill.cap} automated messages a day, the first messages alone take about{" "}
                {Math.ceil(backfill.count / backfill.cap)} days to go out, and other sequences wait behind them.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setBackfill(null)}>Not now</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void runBackfill()}>Apply to {backfill.count}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MultiCheck<T extends string>({ label, options, value, onChange }: { label: string; options: { value: T; label: string }[]; value: T[]; onChange: (v: T[]) => void }) {
  return (
    <fieldset className="m-0 border-0 p-0">
      <legend className="mb-1 p-0 text-xs font-bold uppercase tracking-wide text-slate-500">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <label key={o.value} className={`cursor-pointer rounded-full border px-2.5 py-1 text-xs font-semibold ${on ? "border-indigo-400 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300" : "border-slate-200 dark:border-slate-700"}`}>
              <input type="checkbox" className="sr-only" checked={on} onChange={() => onChange(on ? value.filter((x) => x !== o.value) : [...value, o.value])} />
              {o.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function RuleEditor({
  id,
  initial,
  stages,
  sequences,
  sources,
  onClose,
  onSaved,
}: {
  id: string | null;
  initial: RuleBody;
  stages: Option[];
  sequences: Option[];
  sources: string[];
  onClose: () => void;
  onSaved: (rule: Rule, warnings: string[], isNew: boolean) => void | Promise<void>;
}) {
  const [b, setB] = useState<RuleBody>(() => JSON.parse(JSON.stringify(initial)) as RuleBody);
  const [check, setCheck] = useState<{ errors: string[]; warnings: string[] }>({ errors: [], warnings: [] });
  const [saving, setSaving] = useState(false);
  const [showIf, setShowIf] = useState(
    Boolean(initial.conditions.stageIds?.length || initial.conditions.sources?.length || initial.conditions.createdVia?.length)
  );
  const timer = useRef<number | null>(null);

  const usableSeqs = sequences.filter((s) => s.enabled !== false);
  const moveOn = b.actions.moveStageId !== null && b.actions.moveStageId !== undefined;
  const enrollOn = Boolean(b.actions.enroll);

  useEffect(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      apiRequest<{ errors: string[]; warnings: string[] }>("/api/v1/automation-rules/validate", {
        method: "POST",
        body: JSON.stringify({ rule: b, id }),
      })
        .then(setCheck)
        .catch(() => {});
    }, 400);
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [b, id]);

  const set = (patch: Partial<RuleBody>) => setB((prev) => ({ ...prev, ...patch }));
  const setTrigger = (patch: Partial<RuleBody["trigger"]>) => setB((prev) => ({ ...prev, trigger: { ...prev.trigger, ...patch } }));
  const setActions = (patch: Partial<RuleBody["actions"]>) => setB((prev) => ({ ...prev, actions: { ...prev.actions, ...patch } }));
  const setCond = (patch: Partial<RuleBody["conditions"]>) => setB((prev) => ({ ...prev, conditions: { ...prev.conditions, ...patch } }));

  const save = async () => {
    setSaving(true);
    try {
      const payload = {
        ...b,
        name: b.name.trim() || "Untitled rule",
        actions: { moveStageId: moveOn ? b.actions.moveStageId : null, enroll: enrollOn ? b.actions.enroll : null },
      };
      const res = await apiRequest<{ rule: Rule; warnings: string[] }>(id ? `/api/v1/automation-rules/${id}` : "/api/v1/automation-rules", {
        method: id ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      });
      await onSaved(res.rule, res.warnings, !id);
    } catch (e) {
      const errs = ((e as { details?: { errors?: string[] } }).details?.errors) ?? [errorText(e)];
      setCheck((c) => ({ ...c, errors: errs }));
    } finally {
      setSaving(false);
    }
  };

  const label = "flex flex-col gap-1 text-sm font-semibold text-slate-700 dark:text-slate-300";
  return (
    <div className="fixed inset-0 z-[100] flex justify-end bg-slate-900/40" role="dialog" aria-modal="true" aria-label={id ? "Edit rule" : "New rule"}>
      <div className="h-full w-full max-w-lg overflow-y-auto bg-white dark:bg-slate-900 p-6 shadow-xl space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="m-0 text-xl font-bold">{id ? "Edit rule" : "New rule"}</h2>
          <button type="button" className="btn btn-secondary btn-xs" onClick={onClose}>Close</button>
        </div>

        <label className={label}>
          Name
          <input className="crm-ctl" value={b.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. New enquiry → Welcome" />
        </label>

        <section className="space-y-2">
          <h3 className="m-0 text-xs font-bold uppercase tracking-wide text-slate-500">1. When</h3>
          <select
            className="crm-ctl"
            aria-label="Trigger"
            value={b.trigger.type}
            onChange={(e) => setB((prev) => ({ ...prev, trigger: { type: e.target.value as TriggerType, stageId: null, sequenceId: null } }))}
          >
            {(Object.keys(TRIGGER_LABEL) as TriggerType[]).map((t) => (
              <option key={t} value={t}>{TRIGGER_LABEL[t]}</option>
            ))}
          </select>
          {b.trigger.type === "stage_entered" && (
            <select className="crm-ctl" aria-label="Trigger stage" value={b.trigger.stageId ?? ""} onChange={(e) => setTrigger({ stageId: e.target.value || null })}>
              <option value="">Pick a stage…</option>
              {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          {b.trigger.type === "sequence_finished_no_reply" && (
            <>
              <select className="crm-ctl" aria-label="Watched sequence" value={b.trigger.sequenceId ?? ""} onChange={(e) => setTrigger({ sequenceId: e.target.value || null })}>
                <option value="">Any sequence</option>
                {sequences.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <p className="m-0 text-xs text-slate-500">“No reply” counts from when the last message is sent. Set the wait on the sequence (default 48 hours).</p>
            </>
          )}
        </section>

        <section className="space-y-2">
          <button type="button" className="text-xs font-bold uppercase tracking-wide text-slate-500 hover:text-slate-800" onClick={() => setShowIf((v) => !v)} aria-expanded={showIf}>
            2. Only if {showIf ? "▾" : "▸"} <span className="normal-case font-normal">(optional)</span>
          </button>
          {showIf && (
            <div className="space-y-3">
              <MultiCheck label="Lead is in stage" options={stages.map((s) => ({ value: s.id, label: s.name }))} value={b.conditions.stageIds ?? []} onChange={(v) => setCond({ stageIds: v })} />
              {sources.length > 0 && (
                <MultiCheck label="Source is" options={sources.map((s) => ({ value: s, label: s }))} value={b.conditions.sources ?? []} onChange={(v) => setCond({ sources: v })} />
              )}
              <MultiCheck
                label="Lead came from"
                options={(Object.keys(CREATED_VIA_LABEL) as CreatedVia[]).map((c) => ({ value: c, label: CREATED_VIA_LABEL[c] }))}
                value={b.conditions.createdVia ?? []}
                onChange={(v) => setCond({ createdVia: v })}
              />
            </div>
          )}
        </section>

        <section className="space-y-3">
          <h3 className="m-0 text-xs font-bold uppercase tracking-wide text-slate-500">3. Then</h3>
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input type="checkbox" checked={moveOn} onChange={(e) => setActions({ moveStageId: e.target.checked ? stages[0]?.id ?? "" : null })} />
            Move to stage
          </label>
          {moveOn && (
            <select className="crm-ctl" aria-label="Move to stage" value={b.actions.moveStageId ?? ""} onChange={(e) => setActions({ moveStageId: e.target.value })}>
              {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              checked={enrollOn}
              onChange={(e) => setActions({ enroll: e.target.checked ? { sequenceId: usableSeqs[0]?.id ?? null, ifEnrolled: "skip" } : null })}
            />
            Start a sequence
          </label>
          {enrollOn && b.actions.enroll && (
            <div className="space-y-2 pl-6">
              <select
                className="crm-ctl"
                aria-label="Sequence to start"
                value={b.actions.enroll.sequenceId ?? ""}
                onChange={(e) => setActions({ enroll: { ...b.actions.enroll!, sequenceId: e.target.value || null } })}
              >
                <option value="">Pick a sequence…</option>
                {usableSeqs.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <div className="text-xs text-slate-600 dark:text-slate-300 space-y-1">
                <span className="font-semibold">If the lead is already in a sequence:</span>
                {(["skip", "replace"] as const).map((v) => (
                  <label key={v} className="flex items-center gap-2">
                    <input type="radio" name="ifEnrolled" checked={b.actions.enroll!.ifEnrolled === v} onChange={() => setActions({ enroll: { ...b.actions.enroll!, ifEnrolled: v } })} />
                    {v === "skip" ? "Leave it" : "Stop it and start this one"}
                  </label>
                ))}
              </div>
              <p className="m-0 text-xs text-slate-500">Leads marked Do not message, opted out (STOP) or paused are never started; a move still happens.</p>
            </div>
          )}
        </section>

        <section className="space-y-1">
          <h3 className="m-0 text-xs font-bold uppercase tracking-wide text-slate-500">4. How often</h3>
          {(["once_per_lead", "every_time"] as const).map((v) => (
            <label key={v} className="flex items-center gap-2 text-sm">
              <input type="radio" name="runLimit" checked={b.runLimit === v} onChange={() => set({ runLimit: v })} />
              {v === "once_per_lead" ? "Once per lead" : "Every time"}
            </label>
          ))}
        </section>

        {check.errors.length > 0 && (
          <ul role="alert" className="m-0 p-3 list-none rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-sm space-y-1">
            {check.errors.map((e) => <li key={e}>{e}</li>)}
          </ul>
        )}
        {check.warnings.length > 0 && (
          <ul className="m-0 p-3 list-none rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm space-y-1 dark:bg-amber-950/40 dark:border-amber-900 dark:text-amber-200">
            {check.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        )}

        <div className="flex justify-end gap-2 border-t border-slate-100 dark:border-slate-800 pt-4">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={saving || check.errors.length > 0} onClick={() => void save()}>
            {saving ? "Saving…" : "Save rule"}
          </button>
        </div>
      </div>
    </div>
  );
}
