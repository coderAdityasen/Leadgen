/**
 * U1 (2026-12-15 complaint): import can update leads that are already in LeadDesk.
 * Text and labels for the import modal (kept here so they can be unit-tested).
 */
export type ExistingMode = "skip" | "update";

export interface ImportPreviewCounts {
  wouldCreate: number;
  wouldUpdate?: number;
  duplicateCount: number;
  unchangedCount?: number;
  keptCount?: number;
  unknownStageCount?: number;
  unknownStageNames?: string[];
  tagsDroppedCount?: number;
  notesTooLongCount?: number;
}

const n = (x: number) => x.toLocaleString("en-IN");
const plural = (x: number, one: string, many: string) => (x === 1 ? `1 ${one}` : `${n(x)} ${many}`);

/** Body for POST /api/v1/leads/import. */
export function importBody(opts: {
  csv: string;
  dryRun: boolean;
  stageId?: string;
  runNewLeadRules: boolean;
  existing: ExistingMode;
  runStageRules: boolean;
}): Record<string, unknown> {
  return {
    csv: opts.csv,
    dryRun: opts.dryRun,
    stageId: opts.stageId || undefined,
    runNewLeadRules: !opts.dryRun && opts.runNewLeadRules,
    existing: opts.existing,
    runStageRules: !opts.dryRun && opts.existing === "update" && opts.runStageRules,
  };
}

/** Preview lines about phones already in LeadDesk. */
export function existingLines(p: ImportPreviewCounts, mode: ExistingMode): string[] {
  if (mode === "skip") {
    return [`${plural(p.duplicateCount, "row", "rows")} skipped: phone already in LeadDesk or repeated in the file`];
  }
  const out = [`${plural(p.wouldUpdate ?? 0, "existing lead", "existing leads")} will be updated (blank fields filled, tags added, new notes appended, stage moved where the file names one)`];
  if (p.unchangedCount) out.push(`${plural(p.unchangedCount, "existing lead has", "existing leads have")} nothing new in the file`);
  if (p.keptCount) out.push(`${plural(p.keptCount, "row has", "rows have")} a different name/email/company/source/campaign than the lead: LeadDesk keeps what your team saved`);
  if (p.tagsDroppedCount) out.push(`${plural(p.tagsDroppedCount, "lead", "leads")} would pass 20 tags: extra tags left out`);
  if (p.notesTooLongCount) out.push(`${plural(p.notesTooLongCount, "row's notes were", "rows' notes were")} not added (lead notes would pass 10,000 characters)`);
  return out;
}

/** Warning for stage names in the file that the desk does not have ("" when none). */
export function unknownStageText(p: ImportPreviewCounts, defaultStageName: string): string {
  const count = p.unknownStageCount ?? 0;
  if (!count) return "";
  const names = (p.unknownStageNames ?? []).slice(0, 5).map((s) => `"${s}"`).join(", ");
  return `${plural(count, "row names a stage", "rows name stages")} LeadDesk does not have (${names}). New leads from those rows go to ${defaultStageName}; existing leads stay where they are. Fix the name or add the stage first.`;
}

/** Main button label. */
export function importButtonLabel(p: ImportPreviewCounts | null, mode: ExistingMode): string {
  if (!p) return "Import";
  const create = p.wouldCreate;
  const update = mode === "update" ? p.wouldUpdate ?? 0 : 0;
  if (create && update) return `Import ${n(create)} new, update ${n(update)}`;
  if (update) return `Update ${n(update)} lead${update === 1 ? "" : "s"}`;
  return `Import ${n(create)} lead${create === 1 ? "" : "s"}`;
}

export function canSubmit(p: ImportPreviewCounts | null, mode: ExistingMode): boolean {
  if (!p) return false;
  return p.wouldCreate > 0 || (mode === "update" && (p.wouldUpdate ?? 0) > 0);
}

/** Toast after the import. */
export function importDoneText(created: number, updated: number): string {
  if (created && updated) return `${plural(created, "lead", "leads")} imported, ${n(updated)} updated.`;
  if (updated) return `${plural(updated, "lead", "leads")} updated.`;
  return `${plural(created, "lead", "leads")} imported.`;
}
