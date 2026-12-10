/** Automation rules: API types and the plain-sentence wording used by the page and lead view. */

export type TriggerType = "lead_created" | "stage_entered" | "sequence_finished_no_reply" | "lead_replied";
export type CreatedVia = "inbound" | "manual" | "import" | "extension";

export interface RuleBody {
  name: string;
  enabled?: boolean;
  trigger: { type: TriggerType; stageId?: string | null; sequenceId?: string | null };
  conditions: { stageIds?: string[]; sources?: string[]; createdVia?: CreatedVia[] };
  actions: { moveStageId?: string | null; enroll?: { sequenceId: string | null; ifEnrolled: "skip" | "replace" } | null };
  runLimit: "once_per_lead" | "every_time";
}

export interface Rule extends RuleBody {
  id: string;
  enabled: boolean;
  position: number;
  disabledReason: string | null;
  stats7d?: { applied: number; skipped: number; lastAppliedAt: string | null };
}

export interface RunItem {
  id: string;
  ruleId: string;
  ruleName: string;
  leadId: string;
  leadName: string | null;
  outcome: "applied" | "skipped";
  skipReason: string | null;
  detail: { movedTo?: string; enrolledIn?: string; replaced?: string; enrollSkipped?: string } | null;
  at: string;
}

export interface Names {
  stage: (id: string | null | undefined) => string;
  sequence: (id: string | null | undefined) => string;
}

export const TRIGGER_LABEL: Record<TriggerType, string> = {
  lead_created: "A new lead arrives",
  stage_entered: "A lead enters a stage",
  sequence_finished_no_reply: "A sequence finishes with no reply",
  lead_replied: "A lead replies",
};

export const CREATED_VIA_LABEL: Record<CreatedVia, string> = {
  inbound: "WhatsApp",
  manual: "added manually",
  import: "CSV import",
  extension: "WhatsApp side panel",
};

export const SKIP_REASON: Record<string, string> = {
  paused: "automation rules are paused",
  archived: "the lead is archived",
  depth_limit: "too many rules in a row (chain limit 3)",
  already_ran: "this rule already ran for this lead",
  do_not_message: "the lead is marked Do not message",
  automation_paused: "automation is paused for this lead",
  possible_duplicate: "the lead may be a duplicate (merge or dismiss first)",
  no_phone: "the lead has no phone number",
  sequence_unavailable: "the sequence is off or has no steps",
  already_enrolled: "the lead is already in a sequence",
  already_in_stage: "the lead is already in that stage",
  nothing_to_do: "nothing to do",
  archived_lead: "the lead is archived",
};

export const DISABLED_REASON: Record<string, string> = {
  sequence_disabled: "Its sequence was turned off.",
  sequence_deleted: "Its sequence was deleted.",
  stage_deleted: "A stage it uses was deleted. Pick a new stage, then turn it back on.",
};

export function skipText(code: string | null | undefined): string {
  if (!code) return "skipped";
  return SKIP_REASON[code] ?? code.replace(/_/g, " ");
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);

/** "When a new lead arrives (from WhatsApp or added manually) → start “Welcome”." */
export function describeRule(r: RuleBody, n: Names): { when: string; onlyIf: string | null; then: string } {
  let when = TRIGGER_LABEL[r.trigger.type];
  if (r.trigger.type === "stage_entered") when = `A lead enters ${n.stage(r.trigger.stageId)}`;
  if (r.trigger.type === "sequence_finished_no_reply") {
    when = r.trigger.sequenceId ? `“${n.sequence(r.trigger.sequenceId)}” finishes with no reply` : "Any sequence finishes with no reply";
  }
  const conds: string[] = [];
  if (r.conditions.createdVia?.length) conds.push(`it came from ${list(r.conditions.createdVia.map((c) => CREATED_VIA_LABEL[c]))}`);
  if (r.conditions.stageIds?.length) conds.push(`it is in ${list(r.conditions.stageIds.map((s) => n.stage(s)))}`);
  if (r.conditions.sources?.length) conds.push(`its source is ${list(r.conditions.sources)}`);
  const acts: string[] = [];
  if (r.actions.moveStageId) acts.push(`move to ${n.stage(r.actions.moveStageId)}`);
  if (r.actions.enroll?.sequenceId) {
    acts.push(
      `start “${n.sequence(r.actions.enroll.sequenceId)}”${r.actions.enroll.ifEnrolled === "replace" ? " (stopping any running sequence)" : ""}`
    );
  }
  return { when, onlyIf: conds.length ? conds.join(" and ") : null, then: acts.join(", then ") || "do nothing" };
}

export function runText(run: RunItem, n: Names): string {
  if (run.outcome === "skipped") return `Skipped “${run.ruleName}”: ${skipText(run.skipReason)}.`;
  const parts: string[] = [];
  if (run.detail?.movedTo) parts.push(`moved to ${n.stage(run.detail.movedTo)}`);
  if (run.detail?.enrolledIn) parts.push(`started “${n.sequence(run.detail.enrolledIn)}”`);
  let s = `Rule “${run.ruleName}” ${parts.join(" and ") || "ran"}.`;
  if (run.detail?.enrollSkipped) s += ` Sequence not started: ${skipText(run.detail.enrollSkipped)}.`;
  return s;
}
