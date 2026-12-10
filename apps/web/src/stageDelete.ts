/** Web side of stage delete (2026-12-10): what the confirm box says, and the toast after it. */

export interface StageUsage {
  id: string;
  name: string;
  leads: number;
  archivedLeads: number;
  stageCount: number;
  rules: { id: string; name: string; enabled: boolean; uses: ("trigger" | "move" | "condition")[] }[];
}

export interface DeleteStageResult {
  deleted: { id: string; name: string };
  movedLeads: number;
  movedTo: { id: string; name: string } | null;
  rulesDisabled: { id: string; name: string }[];
}

const n = (x: number) => x.toLocaleString("en-IN");
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;

export interface DeletePlan {
  /** Deleting is impossible (only stage). */
  blocked: string | null;
  /** Leads (incl. archived) must go somewhere first. */
  needsTarget: boolean;
  /** Stages the leads can move to (everything but this one, in board order). */
  targets: { id: string; name: string }[];
  /** Lines for the confirm box. */
  lines: string[];
}

export function deletePlan(usage: StageUsage, stages: { id: string; name: string }[]): DeletePlan {
  const targets = stages.filter((s) => s.id !== usage.id).map((s) => ({ id: s.id, name: s.name }));
  if (usage.stageCount <= 1 || targets.length === 0) {
    return { blocked: "This is the only stage. Add another stage before deleting it.", needsTarget: false, targets, lines: [] };
  }
  const total = usage.leads + usage.archivedLeads;
  const lines: string[] = [];
  if (total === 0) lines.push(`No leads are in “${usage.name}”.`);
  else {
    lines.push(
      `${plural(total, "lead")}${usage.archivedLeads ? ` (${n(usage.archivedLeads)} archived)` : ""} will move to the stage you pick. No messages are sent and “enters a stage” rules do not run for this move.`,
    );
  }
  const enabled = usage.rules.filter((r) => r.enabled);
  if (enabled.length) {
    lines.push(`${plural(enabled.length, "automation rule")} ${enabled.length === 1 ? "uses" : "use"} this stage and will be turned off: ${enabled.map((r) => `“${r.name}”`).join(", ")}. Edit ${enabled.length === 1 ? "it" : "them"} and turn ${enabled.length === 1 ? "it" : "them"} back on.`);
  }
  return { blocked: null, needsTarget: total > 0, targets, lines };
}

export function deleteDoneText(r: DeleteStageResult): string {
  let t = `Stage “${r.deleted.name}” deleted.`;
  if (r.movedLeads > 0 && r.movedTo) t += ` ${plural(r.movedLeads, "lead")} moved to “${r.movedTo.name}”.`;
  if (r.rulesDisabled.length) t += ` ${plural(r.rulesDisabled.length, "rule")} turned off (Automations shows “Needs attention”).`;
  return t;
}

export function deleteUrl(stageId: string, moveToStageId: string | null): string {
  const base = `/api/v1/stages/${encodeURIComponent(stageId)}`;
  return moveToStageId ? `${base}?moveTo=${encodeURIComponent(moveToStageId)}` : base;
}
