/**
 * U1 (2026-12-15 complaint): CSV import can update leads that are already in LeadDesk.
 *
 * Before: every row whose phone was already on a lead was skipped as a "duplicate", so a
 * refreshed spreadsheet (new tags, survey done, email collected) changed nothing, and an
 * all-existing file could not even be submitted. Now `existing: "update"` fills what the lead
 * is missing, adds tags, appends new notes and moves the stage the file names. Nothing the
 * team already typed is overwritten.
 */
import type { Db } from "./db.js";
import { MAX_TAGS, addLeadTags } from "./leadSource.js";
import { emitAutomationEvent } from "./automation.js";

export type ExistingMode = "skip" | "update";
export const NOTES_MAX = 10_000;

export interface ImportRowValues {
  name: string | null;
  email: string | null;
  company: string | null;
  notes: string;
  /** Only when the row's stage column named a known stage (blank / unknown: never moved). */
  explicitStageId: string | null;
  source: string | null;
  campaign: string | null;
  tags: string[];
}

export interface ExistingLead {
  id: string;
  display_name: string;
  name_is_placeholder: number | null;
  email: string | null;
  company: string | null;
  notes: string | null;
  stage_id: string;
  source: string | null;
  campaign: string | null;
}

export interface LeadUpdatePlan {
  displayName?: string;
  email?: string;
  company?: string;
  source?: string;
  campaign?: string;
  notes?: string;
  stageId?: string;
  addTags: string[];
  /** Tags left out because the lead would pass 20 tags. */
  tagsDropped: number;
  /** Row notes not appended because the notes would pass 10,000 characters. */
  notesTooLong: boolean;
  /** Fields where the file has a different value than the lead (kept as is). */
  kept: string[];
}

const blank = (v: string | null | undefined) => v == null || v.trim() === "";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** What an import row would change on an existing lead. Pure: no database access. */
export function planLeadUpdate(lead: ExistingLead, currentTags: string[], row: ImportRowValues): LeadUpdatePlan {
  const plan: LeadUpdatePlan = { addTags: [], tagsDropped: 0, notesTooLong: false, kept: [] };
  if (row.name) {
    if (lead.name_is_placeholder) plan.displayName = row.name;
    else if (!same(lead.display_name, row.name)) plan.kept.push("name");
  }
  for (const key of ["email", "company", "source", "campaign"] as const) {
    const v = row[key];
    if (!v) continue;
    if (blank(lead[key])) plan[key] = v;
    else if (!same(lead[key]!, v)) plan.kept.push(key);
  }
  const rowNotes = row.notes.trim();
  if (rowNotes) {
    const cur = lead.notes ?? "";
    if (!cur.includes(rowNotes)) {
      const next = cur.trim() ? `${cur.replace(/\s+$/, "")}\n\n${rowNotes}` : rowNotes;
      if (next.length > NOTES_MAX) plan.notesTooLong = true;
      else plan.notes = next;
    }
  }
  if (row.explicitStageId && row.explicitStageId !== lead.stage_id) plan.stageId = row.explicitStageId;
  const have = new Set(currentTags);
  const room = Math.max(0, MAX_TAGS - have.size);
  const fresh = row.tags.filter((t) => !have.has(t));
  plan.addTags = fresh.slice(0, room);
  plan.tagsDropped = fresh.length - plan.addTags.length;
  return plan;
}

export function planChanges(plan: LeadUpdatePlan): boolean {
  return (
    plan.displayName !== undefined || plan.email !== undefined || plan.company !== undefined ||
    plan.source !== undefined || plan.campaign !== undefined || plan.notes !== undefined ||
    plan.stageId !== undefined || plan.addTags.length > 0
  );
}

/** Apply a plan inside the caller's transaction. Stage rules run only when asked (opt-in, like new-lead rules). */
export async function applyLeadUpdate(
  db: Db,
  lead: ExistingLead,
  plan: LeadUpdatePlan,
  now: number,
  opts: { runStageRules: boolean }
): Promise<void> {
  const sets: string[] = [];
  const args: unknown[] = [];
  const set = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    args.push(v);
  };
  if (plan.displayName !== undefined) {
    set("display_name", plan.displayName);
    set("name_is_placeholder", 0);
  }
  if (plan.email !== undefined) set("email", plan.email);
  if (plan.company !== undefined) set("company", plan.company);
  if (plan.source !== undefined) set("source", plan.source);
  if (plan.campaign !== undefined) set("campaign", plan.campaign);
  if (plan.notes !== undefined) set("notes", plan.notes);
  if (plan.stageId !== undefined) {
    set("stage_id", plan.stageId);
    set("stage_changed_at", now);
  }
  set("updated_at", now);
  await db.prepare(`UPDATE lead SET ${sets.join(", ")} WHERE id = ?`).run(...args, lead.id);
  if (plan.addTags.length) await addLeadTags(db, lead.id, plan.addTags);
  if (plan.stageId !== undefined && opts.runStageRules) {
    await emitAutomationEvent(db, { type: "stage_entered", leadId: lead.id, stageId: plan.stageId, origin: "import", depth: 0, causedByRuleId: null }, now);
  }
}
