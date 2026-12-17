import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../api.js";
import { errorText, type BoardStage } from "../crmBoard.js";
import { archivedDuplicatesText, restoreBulkBody, restoredText } from "../leadRestore.js";
import { canSubmit, existingLines, importBody, importButtonLabel, unknownStageText, type ExistingMode } from "../importUpdate.js";

/** Bulk CSV import (grok/bug-fixing Phase 2): preview with a dry run, then import. */
interface ImportResult {
  dryRun: boolean;
  total: number;
  created: number;
  wouldCreate: number;
  duplicateCount: number;
  archivedDuplicateCount?: number;
  archivedDuplicateIds?: string[];
  invalidCount: number;
  duplicates: { row: number; phone: string; existingLeadId: string | null }[];
  invalid: { row: number; reason: string }[];
  unknownColumns: string[];
  newSources?: string[];
  updated?: number;
  wouldUpdate?: number;
  unchangedCount?: number;
  keptCount?: number;
  tagsDroppedCount?: number;
  notesTooLongCount?: number;
  unknownStageCount?: number;
  unknownStageNames?: string[];
}

const MAX_BYTES = 8 * 1024 * 1024;

export function ImportLeadsModal({
  stages,
  defaultStageId,
  onClose,
  onImported,
}: {
  stages: BoardStage[];
  defaultStageId?: string | null;
  onClose: () => void;
  onImported: (created: number, updated: number) => void;
}) {
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [stageId, setStageId] = useState(defaultStageId || stages[0]?.id || "");
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);
  // Automation rules: imported (often old) leads skip "new lead" rules unless this is ticked.
  const [newLeadRules, setNewLeadRules] = useState<string[]>([]);
  const [runNewLeadRules, setRunNewLeadRules] = useState(false);
  // U1: phones already in LeadDesk: skip them, or update those leads from the file.
  const [existingMode, setExistingMode] = useState<ExistingMode>("skip");
  const [runStageRules, setRunStageRules] = useState(false);
  useEffect(() => {
    apiRequest<{ items: { name: string; enabled: boolean; trigger: { type: string } }[] }>("/api/v1/automation-rules")
      .then((r) => setNewLeadRules(r.items.filter((x) => x.enabled && x.trigger.type === "lead_created").map((x) => x.name)))
      .catch(() => {});
  }, []);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const restoreArchived = async () => {
    const ids = preview?.archivedDuplicateIds ?? [];
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiRequest<{ changed: number }>("/api/v1/leads/bulk", { method: "POST", body: JSON.stringify(restoreBulkBody(ids)) });
      setRestoreMsg(restoredText(r.changed));
      setPreview((p) => (p ? { ...p, archivedDuplicateCount: 0, archivedDuplicateIds: [] } : p));
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async (dryRun: boolean) => {
    if (!csv) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<ImportResult>("/api/v1/leads/import", {
        method: "POST",
        body: JSON.stringify(importBody({
          csv, dryRun, stageId, runNewLeadRules: runNewLeadRules && newLeadRules.length > 0, existing: existingMode, runStageRules,
        })),
      });
      if (dryRun) setPreview(res);
      else onImported(res.created, res.updated ?? 0);
    } catch (err) {
      setError(errorText(err, "Import failed."));
    } finally {
      setBusy(false);
    }
  };

  const pickFile = async (file: File | undefined) => {
    setPreview(null);
    setError(null);
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setError("File is larger than 8 MB; split it into smaller files.");
      return;
    }
    setFileName(file.name);
    setCsv(await file.text());
  };

  useEffect(() => {
    if (csv) void run(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [csv, stageId, existingMode]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-content max-h-[92vh] overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <div className="mb-4 flex items-center justify-between">
          <h2 id="import-title" className="m-0 text-xl font-bold text-slate-900 dark:text-white">Import leads (CSV)</h2>
          <button type="button" className="text-slate-400 hover:text-slate-700" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <p className="mt-0 text-sm text-slate-500 dark:text-slate-400">
          Columns: <code>name, phone</code> (required), <code>email, company, notes, stage, source, campaign, tags</code>. Up to 10,000 rows.
          Numbers without a country code use your desk's country. Phones already in LeadDesk are skipped, or their leads updated (choose below).
        </p>
        {error && (
          <div role="alert" className="mb-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>
        )}
        <div className="flex flex-col gap-3">
          <input type="file" accept=".csv,text/csv" onChange={(e) => void pickFile(e.target.files?.[0])} aria-label="CSV file" />
          <label className="flex flex-col gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-300">
            Stage for rows without a stage
            <select value={stageId} onChange={(e) => setStageId(e.target.value)}>
              {stages.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-300">
            Phones already in LeadDesk
            <select value={existingMode} onChange={(e) => setExistingMode(e.target.value as ExistingMode)} aria-label="Phones already in LeadDesk">
              <option value="skip">Skip those rows</option>
              <option value="update">Update those leads (fill blanks, add tags, append notes, move stage)</option>
            </select>
          </label>
          {existingMode === "update" && (
            <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
              <input type="checkbox" className="mt-0.5" checked={runStageRules} onChange={(e) => setRunStageRules(e.target.checked)} />
              <span>
                <span className="font-semibold">Run stage rules for leads the file moves</span>
                <span className="block text-xs text-slate-500">Off: the stage changes quietly (no sequence or message starts).</span>
              </span>
            </label>
          )}
          {newLeadRules.length > 0 && (
            <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
              <input type="checkbox" className="mt-0.5" checked={runNewLeadRules} onChange={(e) => setRunNewLeadRules(e.target.checked)} />
              <span>
                <span className="font-semibold">Run new-lead rules for these leads</span>
                <span className="block text-xs text-slate-500">
                  Off: imported leads don’t get “{newLeadRules[0]}”{newLeadRules.length > 1 ? ` or ${newLeadRules.length - 1} other rule${newLeadRules.length > 2 ? "s" : ""}` : ""}. Turn on only for fresh enquiries.
                </span>
              </span>
            </label>
          )}
          {preview && (
            <div className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
              <p className="m-0 font-semibold">{fileName}: {preview.total} rows</p>
              <ul className="my-2 pl-5">
                <li>{preview.wouldCreate} new leads will be created</li>
                {existingLines(preview, existingMode).map((line) => (
                  <li key={line}>{line}</li>
                ))}
                {unknownStageText(preview, stages.find((s) => s.id === stageId)?.name ?? "the default stage") && (
                  <li className="text-amber-700 dark:text-amber-400">
                    {unknownStageText(preview, stages.find((s) => s.id === stageId)?.name ?? "the default stage")}
                  </li>
                )}
                {archivedDuplicatesText(preview.archivedDuplicateCount) && (
                  <li>
                    {archivedDuplicatesText(preview.archivedDuplicateCount)}{" "}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy || (preview.archivedDuplicateIds ?? []).length === 0}
                      onClick={() => void restoreArchived()}
                    >
                      Restore {preview.archivedDuplicateCount}
                    </button>
                  </li>
                )}
                {restoreMsg && <li>{restoreMsg}</li>}
                <li>{preview.invalidCount} rows with problems skipped</li>
                {(preview.newSources ?? []).length > 0 && <li>New sources will be added: {preview.newSources!.join(", ")}</li>}
                {preview.unknownColumns.length > 0 && <li>Ignored columns: {preview.unknownColumns.join(", ")}</li>}
              </ul>
              {preview.invalid.length > 0 && (
                <details>
                  <summary className="cursor-pointer">Rows with problems</summary>
                  <ul className="max-h-40 overflow-y-auto pl-5 text-xs">
                    {preview.invalid.map((x) => (
                      <li key={x.row}>Row {x.row}: {x.reason}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <div className="flex justify-end gap-3 pt-1">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !canSubmit(preview, existingMode)}
              onClick={() => void run(false)}
            >
              {busy ? "Working…" : importButtonLabel(preview, existingMode)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
