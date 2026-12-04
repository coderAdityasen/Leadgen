/**
 * Automation rules: parse a rule from an API body, validate it (errors block a save, warnings
 * don't), and store it. Used by routes/automation.ts and the tests.
 */
import { unfilledPlaceholders } from "./template.js";
import { generateUlid } from "@leaddesk/shared";
import type { Db } from "./db.js";
import {
  CREATED_VIA,
  TRIGGERS,
  ruleFromRow,
  type AutomationRule,
  type CreatedVia,
  type RuleConditions,
  type RuleRow,
  type TriggerType,
} from "./automation.js";

export interface RuleDraft {
  name: string;
  enabled: boolean;
  triggerType: TriggerType;
  triggerStageId: string | null;
  triggerSequenceId: string | null;
  conditions: RuleConditions;
  moveStageId: string | null;
  enrollSequenceId: string | null;
  ifEnrolled: "skip" | "replace";
  runLimit: "once_per_lead" | "every_time";
}

type Parsed = { ok: true; draft: RuleDraft } | { ok: false; error: string };

const strList = (v: unknown, max = 50): string[] | null =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 120) ? (v as string[]) : null;

/**
 * Body shape (the API's):
 *   { name, enabled?, trigger: { type, stageId?, sequenceId? }, conditions?: { stageIds?, sources?, createdVia? },
 *     actions: { moveStageId?, enroll?: { sequenceId, ifEnrolled? } }, runLimit? }
 * With `base`, missing fields keep the base rule's values (PATCH).
 */
export function parseRuleBody(body: unknown, base?: AutomationRule): Parsed {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, any>;
  const bad = (error: string): Parsed => ({ ok: false, error });

  const name = b["name"] !== undefined ? b["name"] : base?.name;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120) return bad("name is required (at most 120 characters).");
  const enabled = b["enabled"] !== undefined ? b["enabled"] : base?.enabled ?? true;
  if (typeof enabled !== "boolean") return bad("enabled must be true or false.");

  const trig = b["trigger"] !== undefined ? b["trigger"] : base ? { type: base.triggerType, stageId: base.triggerStageId, sequenceId: base.triggerSequenceId } : undefined;
  if (!trig || typeof trig !== "object" || !TRIGGERS.includes(trig.type)) return bad(`trigger.type must be one of ${TRIGGERS.join(", ")}.`);
  const triggerType = trig.type as TriggerType;
  const triggerStageId = triggerType === "stage_entered" ? (typeof trig.stageId === "string" && trig.stageId ? trig.stageId : null) : null;
  if (triggerType === "stage_entered" && !triggerStageId) return bad("Pick the stage for “Lead enters a stage”.");
  const triggerSequenceId =
    triggerType === "sequence_finished_no_reply" && typeof trig.sequenceId === "string" && trig.sequenceId ? trig.sequenceId : null;

  const condIn = b["conditions"] !== undefined ? b["conditions"] : base?.conditions ?? {};
  if (!condIn || typeof condIn !== "object" || Array.isArray(condIn)) return bad("conditions must be an object.");
  const known = ["stageIds", "sources", "createdVia"];
  const extra = Object.keys(condIn).filter((k) => !known.includes(k));
  if (extra.length) return bad(`Unknown condition: ${extra.join(", ")}.`);
  const conditions: RuleConditions = {};
  for (const k of ["stageIds", "sources"] as const) {
    if (condIn[k] === undefined || condIn[k] === null) continue;
    const l = strList(condIn[k]);
    if (!l) return bad(`conditions.${k} must be a list of strings.`);
    if (l.length) conditions[k] = l;
  }
  if (condIn.createdVia !== undefined && condIn.createdVia !== null) {
    const l = strList(condIn.createdVia, 4);
    if (!l || !l.every((x) => (CREATED_VIA as string[]).includes(x))) return bad(`conditions.createdVia items must be ${CREATED_VIA.join(", ")}.`);
    if (l.length) conditions.createdVia = l as CreatedVia[];
  }

  const act = b["actions"] !== undefined ? b["actions"] : base
    ? { moveStageId: base.moveStageId, enroll: base.enrollSequenceId ? { sequenceId: base.enrollSequenceId, ifEnrolled: base.ifEnrolled } : null }
    : {};
  if (!act || typeof act !== "object") return bad("actions must be an object.");
  const moveStageId = typeof act.moveStageId === "string" && act.moveStageId ? act.moveStageId : null;
  const enrollSequenceId = act.enroll && typeof act.enroll.sequenceId === "string" && act.enroll.sequenceId ? act.enroll.sequenceId : null;
  const ifEnrolled = act.enroll?.ifEnrolled ?? "skip";
  if (ifEnrolled !== "skip" && ifEnrolled !== "replace") return bad("actions.enroll.ifEnrolled must be skip or replace.");
  if (!moveStageId && !enrollSequenceId) return bad("Choose at least one action: move to a stage and/or start a sequence.");

  const runLimit = b["runLimit"] !== undefined ? b["runLimit"] : base?.runLimit ?? "once_per_lead";
  if (runLimit !== "once_per_lead" && runLimit !== "every_time") return bad("runLimit must be once_per_lead or every_time.");

  return {
    ok: true,
    draft: { name: name.trim(), enabled, triggerType, triggerStageId, triggerSequenceId, conditions, moveStageId, enrollSequenceId, ifEnrolled, runLimit },
  };
}

export interface Validation {
  errors: string[];
  warnings: string[];
}

type Edge = { from: string; to: string; everyTime: boolean };

function ruleEdges(r: Pick<RuleDraft, "triggerType" | "triggerStageId" | "triggerSequenceId" | "moveStageId" | "enrollSequenceId" | "runLimit">, allSequenceIds: string[]): Edge[] {
  let from: string[] = [];
  if (r.triggerType === "stage_entered" && r.triggerStageId) from = [`S:${r.triggerStageId}`];
  if (r.triggerType === "sequence_finished_no_reply") from = r.triggerSequenceId ? [`Q:${r.triggerSequenceId}`] : allSequenceIds.map((q) => `Q:${q}`);
  const to: string[] = [];
  if (r.moveStageId) to.push(`S:${r.moveStageId}`);
  if (r.enrollSequenceId) to.push(`Q:${r.enrollSequenceId}`);
  const everyTime = r.runLimit === "every_time";
  return from.flatMap((f) => to.map((t) => ({ from: f, to: t, everyTime })));
}

function reaches(edges: Edge[], starts: string[], goals: Set<string>): boolean {
  const adj = new Map<string, string[]>();
  for (const e of edges) adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    const n = stack.pop()!;
    if (goals.has(n)) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(adj.get(n) ?? []));
  }
  return false;
}

/** Does saving `draft` close a loop of rules? "error" when every rule in some loop runs every time. */
export function cycleCheck(draft: RuleDraft, others: AutomationRule[], allSequenceIds: string[]): "none" | "warning" | "error" {
  const mine = ruleEdges(draft, allSequenceIds);
  if (mine.length === 0) return "none";
  const otherEdges = others.filter((o) => o.enabled).flatMap((o) => ruleEdges(o, allSequenceIds));
  const check = (onlyEveryTime: boolean) => {
    const own = mine.filter((e) => !onlyEveryTime || e.everyTime);
    const rest = otherEdges.filter((e) => !onlyEveryTime || e.everyTime);
    if (own.length === 0) return false;
    const froms = new Set(own.map((e) => e.from));
    return reaches([...own, ...rest], own.map((e) => e.to), froms);
  };
  if (check(true)) return "error";
  if (check(false)) return "warning";
  return "none";
}

export async function validateRule(db: Db, draft: RuleDraft, selfId?: string, nowMs = Date.now()): Promise<Validation> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const stages = new Map(((await db.prepare("SELECT id, name FROM stage").all()) as { id: string; name: string }[]).map((s) => [s.id, s.name]));
  const seqs = (await db.prepare("SELECT id, name, enabled, (SELECT COUNT(*) FROM sequence_step st WHERE st.sequence_id = s.id) AS steps FROM sequence s").all()) as {
    id: string; name: string; enabled: number; steps: number;
  }[];
  const seqById = new Map(seqs.map((s) => [s.id, s]));

  for (const [label, id] of [["trigger stage", draft.triggerStageId], ["move-to stage", draft.moveStageId]] as const) {
    if (id && !stages.has(id)) errors.push(`The ${label} no longer exists.`);
  }
  for (const id of draft.conditions.stageIds ?? []) if (!stages.has(id)) errors.push("A stage in “Only if” no longer exists.");
  if (draft.triggerSequenceId && !seqById.has(draft.triggerSequenceId)) errors.push("The watched sequence no longer exists.");
  if (draft.enrollSequenceId) {
    const q = seqById.get(draft.enrollSequenceId);
    if (!q) errors.push("The sequence to start no longer exists.");
    else if (!q.enabled) errors.push(`“${q.name}” is turned off. Turn it on first.`);
    else if (q.steps === 0) errors.push(`“${q.name}” has no steps yet.`);
    else if (draft.enabled) {
      // N14: an enabled rule would start sending "[price list]"-style fill-ins to customers.
      const bodies = (await db.prepare("SELECT position, body FROM sequence_step WHERE sequence_id = ? ORDER BY position").all(q.id)) as { position: number; body: string }[];
      const withFillIns = bodies.filter((b) => unfilledPlaceholders(b.body).length > 0).map((b) => b.position + 1);
      if (withFillIns.length) {
        warnings.push(`“${q.name}” still has [fill-in] text in step ${withFillIns.join(", ")}. Leads will receive it exactly as written; replace it before turning this rule on.`);
      }
    }
  }
  if (draft.triggerType === "stage_entered" && draft.moveStageId && draft.moveStageId === draft.triggerStageId) {
    errors.push("A rule for “enters this stage” cannot move the lead into the same stage (it would trigger itself).");
  }

  const others = ((await db.prepare("SELECT * FROM automation_rule").all()) as RuleRow[])
    .map(ruleFromRow)
    .filter((r) => r.id !== selfId);
  const cyc = cycleCheck(draft, others, seqs.map((s) => s.id));
  if (cyc === "error") errors.push("These rules form a loop where every rule runs every time. Set at least one of them to “Once per lead”.");
  if (cyc === "warning") warnings.push("These rules can form a loop. “Once per lead” and the 3-step chain limit stop it, but check it is what you want.");

  // Shadowed: an enabled rule higher up listens for the same thing.
  if (draft.enabled) {
    const selfPos = selfId ? others.length + 1 : Number.MAX_SAFE_INTEGER;
    const self = selfId ? ((await db.prepare("SELECT position FROM automation_rule WHERE id = ?").get(selfId)) as { position: number } | undefined) : undefined;
    const myPos = self?.position ?? selfPos;
    const above = others.find(
      (o) =>
        o.enabled &&
        o.position < myPos &&
        o.triggerType === draft.triggerType &&
        (draft.triggerType !== "stage_entered" || o.triggerStageId === draft.triggerStageId) &&
        (draft.triggerType !== "sequence_finished_no_reply" || o.triggerSequenceId == null || o.triggerSequenceId === draft.triggerSequenceId)
    );
    if (above) warnings.push(`“${above.name}” is above this rule and listens for the same event, so this one only runs for leads it does not match.`);
  }

  // Cap: new leads per day vs the daily automated cap.
  if (draft.triggerType === "lead_created" && draft.enrollSequenceId) {
    const since = nowMs - 14 * 86400_000;
    const row = (await db.prepare("SELECT COUNT(*) AS n FROM lead WHERE created_at >= ?").get(since)) as { n: number };
    const policy = (await db.prepare("SELECT daily_automated_cap FROM desk_policy WHERE id = 1").get()) as { daily_automated_cap: number } | undefined;
    const perDay = Number(row.n) / 14;
    const cap = policy?.daily_automated_cap ?? 80;
    if (perDay > cap) {
      warnings.push(
        `You get about ${Math.round(perDay)} new leads a day but send at most ${cap} automated messages a day. New-lead messages go first, but the rest wait for the next day and the queue will grow.`
      );
    }
  }
  return { errors, warnings };
}

export async function insertRule(db: Db, d: RuleDraft, nowMs = Date.now()): Promise<AutomationRule> {
  const id = generateUlid("rul", nowMs);
  const max = (await db.prepare("SELECT COALESCE(MAX(position), -1) AS p FROM automation_rule").get()) as { p: number };
  await db.prepare(`
    INSERT INTO automation_rule (id, name, enabled, position, trigger_type, trigger_stage_id, trigger_sequence_id, conditions_json,
      move_stage_id, enroll_sequence_id, if_enrolled, run_limit, disabled_reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(id, d.name, d.enabled ? 1 : 0, Number(max.p) + 1, d.triggerType, d.triggerStageId, d.triggerSequenceId, JSON.stringify(d.conditions),
    d.moveStageId, d.enrollSequenceId, d.ifEnrolled, d.runLimit, nowMs, nowMs);
  return (await getRule(db, id))!;
}

export async function updateRule(db: Db, id: string, d: RuleDraft, nowMs = Date.now()): Promise<AutomationRule> {
  await db.prepare(`
    UPDATE automation_rule SET name = ?, enabled = ?, trigger_type = ?, trigger_stage_id = ?, trigger_sequence_id = ?, conditions_json = ?,
      move_stage_id = ?, enroll_sequence_id = ?, if_enrolled = ?, run_limit = ?,
      disabled_reason = CASE WHEN ? = 1 THEN NULL ELSE disabled_reason END, updated_at = ?
    WHERE id = ?
  `).run(d.name, d.enabled ? 1 : 0, d.triggerType, d.triggerStageId, d.triggerSequenceId, JSON.stringify(d.conditions),
    d.moveStageId, d.enrollSequenceId, d.ifEnrolled, d.runLimit, d.enabled ? 1 : 0, nowMs, id);
  return (await getRule(db, id))!;
}

export async function getRule(db: Db, id: string): Promise<AutomationRule | null> {
  const r = (await db.prepare("SELECT * FROM automation_rule WHERE id = ?").get(id)) as RuleRow | undefined;
  return r ? ruleFromRow(r) : null;
}
