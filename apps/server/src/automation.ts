/**
 * Automation rules engine (docs/grok-bug-fixing/AUTOMATION.md).
 *
 *   emit   — a change writes an `automation_event` row in the same transaction, but only when an
 *            enabled rule listens for that event type. With zero rules nothing is written: the
 *            engine is invisible.
 *   drain  — after the request (scheduleDrain) and every sweep: each pending event is claimed and
 *            processed in ONE transaction (claim = conditional UPDATE, so overlapping drains are safe).
 *   plan   — `planActions` is pure: first matching rule wins, guards decide applied / skipped.
 *   sweep  — `automationTick`: closes no-reply waits that are due, drains, prunes old events.
 */
import { generateUlid } from "@leaddesk/shared";
import type { Db } from "./db.js";

export type TriggerType = "lead_created" | "stage_entered" | "sequence_finished_no_reply" | "lead_replied";
export const TRIGGERS: TriggerType[] = ["lead_created", "stage_entered", "sequence_finished_no_reply", "lead_replied"];
export type Origin = "inbound" | "manual" | "bulk" | "import" | "extension" | "automation" | "backfill";
export type CreatedVia = "inbound" | "manual" | "import" | "extension";
export const CREATED_VIA: CreatedVia[] = ["inbound", "manual", "import", "extension"];

/** Rule-caused chains deeper than this are cut (a rule's move fires stage_entered one level deeper). */
export const MAX_DEPTH = 3;
/** First step of a sequence started by a "new lead" rule: same lane as AI replies, ahead of drip (3). */
export const WELCOME_CLAIM_PRIORITY = 2;
export const EVENT_MAX_ATTEMPTS = 5;
const PRUNE_DONE_AFTER_MS = 7 * 24 * 3600_000;
/** The run log (rule page + lead page history) keeps 180 days. */
const PRUNE_RUNS_AFTER_MS = 180 * 24 * 3600_000;

export interface RuleConditions {
  stageIds?: string[];
  sources?: string[];
  createdVia?: CreatedVia[];
}

export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  triggerType: TriggerType;
  triggerStageId: string | null;
  triggerSequenceId: string | null;
  conditions: RuleConditions;
  moveStageId: string | null;
  enrollSequenceId: string | null;
  ifEnrolled: "skip" | "replace";
  runLimit: "once_per_lead" | "every_time";
  disabledReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RuleRow {
  id: string;
  name: string;
  enabled: number;
  position: number;
  trigger_type: TriggerType;
  trigger_stage_id: string | null;
  trigger_sequence_id: string | null;
  conditions_json: string;
  move_stage_id: string | null;
  enroll_sequence_id: string | null;
  if_enrolled: "skip" | "replace";
  run_limit: "once_per_lead" | "every_time";
  disabled_reason: string | null;
  created_at: number;
  updated_at: number;
}

export function ruleFromRow(r: RuleRow): AutomationRule {
  let conditions: RuleConditions = {};
  try {
    conditions = JSON.parse(r.conditions_json || "{}") as RuleConditions;
  } catch {
    conditions = {};
  }
  return {
    id: r.id,
    name: r.name,
    enabled: Boolean(r.enabled),
    position: r.position,
    triggerType: r.trigger_type,
    triggerStageId: r.trigger_stage_id,
    triggerSequenceId: r.trigger_sequence_id,
    conditions,
    moveStageId: r.move_stage_id,
    enrollSequenceId: r.enroll_sequence_id,
    ifEnrolled: r.if_enrolled,
    runLimit: r.run_limit,
    disabledReason: r.disabled_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface AutomationEvent {
  id: string;
  type: TriggerType;
  lead_id: string;
  stage_id: string | null;
  sequence_id: string | null;
  enrollment_id: string | null;
  origin: Origin;
  caused_by_rule_id: string | null;
  depth: number;
}

export interface NewAutomationEvent {
  type: TriggerType;
  leadId: string;
  origin: Origin;
  stageId?: string | null;
  sequenceId?: string | null;
  enrollmentId?: string | null;
  causedByRuleId?: string | null;
  depth?: number;
}

/* ------------------------------------------------------------------ emit */

/** Is there an enabled rule that could match an event of this type (and parameter)? */
export async function hasListener(db: Db, type: TriggerType, param?: { stageId?: string | null; sequenceId?: string | null }): Promise<boolean> {
  let sql = "SELECT 1 AS x FROM automation_rule WHERE enabled = 1 AND trigger_type = ?";
  const args: unknown[] = [type];
  if (type === "stage_entered" && param?.stageId) {
    sql += " AND trigger_stage_id = ?";
    args.push(param.stageId);
  }
  if (type === "sequence_finished_no_reply" && param?.sequenceId) {
    sql += " AND (trigger_sequence_id IS NULL OR trigger_sequence_id = ?)";
    args.push(param.sequenceId);
  }
  return Boolean(await db.prepare(`${sql} LIMIT 1`).get(...args));
}

/**
 * Write an event (call inside the transaction that made the change). Writes nothing when no
 * enabled rule listens for it, so a desk with zero rules never grows this table.
 */
export async function emitAutomationEvent(db: Db, e: NewAutomationEvent, nowMs = Date.now()): Promise<string | null> {
  if (!(await hasListener(db, e.type, { stageId: e.stageId, sequenceId: e.sequenceId }))) return null;
  const id = generateUlid("aev", nowMs);
  await db.prepare(`
    INSERT INTO automation_event (id, type, lead_id, stage_id, sequence_id, enrollment_id, origin, caused_by_rule_id, depth, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(id, e.type, e.leadId, e.stageId ?? null, e.sequenceId ?? null, e.enrollmentId ?? null, e.origin, e.causedByRuleId ?? null, e.depth ?? 0, nowMs);
  return id;
}

/** True when a no-reply rule watches this sequence: then its last step waits instead of completing. */
export async function sequenceHasNoReplyRule(db: Db, sequenceId: string): Promise<boolean> {
  return hasListener(db, "sequence_finished_no_reply", { sequenceId });
}

/* ------------------------------------------------------------------ plan (pure) */

export interface LeadSnapshot {
  id: string;
  stageId: string;
  source: string | null;
  createdVia: CreatedVia | null;
  doNotMessage: boolean;
  automationPaused: boolean;
  archived: boolean;
  possibleDuplicate: boolean;
  hasPrimaryPhone: boolean;
  /** The lead's active enrollment; `waiting` = every step sent, waiting out the no-reply window. */
  activeEnrollment: { id: string; sequenceId: string; waiting: boolean } | null;
}

export interface PlanContext {
  globalPaused: boolean;
  appliedRuleIds: Set<string>;
  /** Enabled sequences that have at least one step. */
  usableSequenceIds: Set<string>;
  maxDepth?: number;
}

export type Plan =
  | { outcome: "no_match" }
  | { outcome: "skipped"; ruleId: string; reason: string }
  | {
      outcome: "applied";
      ruleId: string;
      moveStageId?: string;
      enroll?: { sequenceId: string; replace: boolean; supersedeWaiting: boolean; claimPriority: number | null };
      /** Why the enroll part was left out while the move still happened. */
      enrollSkipped?: string;
    };

export function triggerMatches(rule: AutomationRule, ev: Pick<AutomationEvent, "type" | "stage_id" | "sequence_id">): boolean {
  if (rule.triggerType !== ev.type) return false;
  if (ev.type === "stage_entered") return rule.triggerStageId != null && rule.triggerStageId === ev.stage_id;
  if (ev.type === "sequence_finished_no_reply") return rule.triggerSequenceId == null || rule.triggerSequenceId === ev.sequence_id;
  return true;
}

export function conditionsMatch(c: RuleConditions, lead: LeadSnapshot): boolean {
  if (c.stageIds && c.stageIds.length > 0 && !c.stageIds.includes(lead.stageId)) return false;
  if (c.sources && c.sources.length > 0) {
    const s = (lead.source ?? "").toLowerCase();
    if (!c.sources.some((x) => x.toLowerCase() === s)) return false;
  }
  if (c.createdVia && c.createdVia.length > 0 && (!lead.createdVia || !c.createdVia.includes(lead.createdVia))) return false;
  return true;
}

/** First enabled rule (by position) whose trigger and conditions match decides; guards follow. */
export function planActions(ev: AutomationEvent, lead: LeadSnapshot, rules: AutomationRule[], ctx: PlanContext): Plan {
  const rule = rules.find((r) => r.enabled && triggerMatches(r, ev) && conditionsMatch(r.conditions, lead));
  if (!rule) return { outcome: "no_match" };
  const skip = (reason: string): Plan => ({ outcome: "skipped", ruleId: rule.id, reason });

  if (ctx.globalPaused) return skip("paused");
  if (lead.archived) return skip("archived");
  if (ev.depth > (ctx.maxDepth ?? MAX_DEPTH)) return skip("depth_limit");
  if (rule.runLimit === "once_per_lead" && ctx.appliedRuleIds.has(rule.id)) return skip("already_ran");

  const moveStageId = rule.moveStageId && rule.moveStageId !== lead.stageId ? rule.moveStageId : undefined;

  let enroll: { sequenceId: string; replace: boolean; supersedeWaiting: boolean; claimPriority: number | null } | undefined;
  let enrollSkipped: string | undefined;
  if (rule.enrollSequenceId) {
    const active = lead.activeEnrollment;
    if (lead.doNotMessage) enrollSkipped = "do_not_message";
    else if (lead.automationPaused) enrollSkipped = "automation_paused";
    else if (lead.possibleDuplicate) enrollSkipped = "possible_duplicate";
    else if (!lead.hasPrimaryPhone) enrollSkipped = "no_phone";
    else if (!ctx.usableSequenceIds.has(rule.enrollSequenceId)) enrollSkipped = "sequence_unavailable";
    else if (active && !active.waiting && active.sequenceId === rule.enrollSequenceId) enrollSkipped = "already_enrolled";
    else if (active && !active.waiting && rule.ifEnrolled === "skip") enrollSkipped = "already_enrolled";
    else {
      enroll = {
        sequenceId: rule.enrollSequenceId,
        replace: Boolean(active && !active.waiting && rule.ifEnrolled === "replace"),
        supersedeWaiting: true,
        claimPriority: ev.type === "lead_created" ? WELCOME_CLAIM_PRIORITY : null,
      };
    }
  }

  if (!moveStageId && !enroll) {
    return skip(enrollSkipped ?? (rule.moveStageId ? "already_in_stage" : "nothing_to_do"));
  }
  return { outcome: "applied", ruleId: rule.id, moveStageId, enroll, enrollSkipped };
}

/* ------------------------------------------------------------------ apply */

export async function loadEnabledRules(db: Db): Promise<AutomationRule[]> {
  const rows = (await db.prepare("SELECT * FROM automation_rule WHERE enabled = 1 ORDER BY position ASC, created_at ASC").all()) as RuleRow[];
  return rows.map(ruleFromRow);
}

async function loadLeadSnapshot(db: Db, leadId: string): Promise<LeadSnapshot | null> {
  const l = (await db.prepare("SELECT * FROM lead WHERE id = ?").get(leadId)) as any;
  if (!l) return null;
  const phone = await db.prepare("SELECT 1 AS x FROM phone_identity WHERE lead_id = ? AND is_primary = 1").get(leadId);
  const enr = (await db
    .prepare("SELECT id, sequence_id, last_step_sent_at, no_reply_due_at FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'")
    .get(leadId)) as { id: string; sequence_id: string; last_step_sent_at: number | null } | undefined;
  return {
    id: l.id,
    stageId: l.stage_id,
    source: l.source ?? null,
    createdVia: (l.created_via ?? null) as CreatedVia | null,
    doNotMessage: Boolean(l.do_not_message),
    automationPaused: Boolean(l.automation_paused),
    archived: Boolean(l.archived_at) || Boolean(l.merged_into),
    possibleDuplicate: Boolean(l.possible_duplicate_of),
    hasPrimaryPhone: Boolean(phone),
    activeEnrollment: enr ? { id: enr.id, sequenceId: enr.sequence_id, waiting: enr.last_step_sent_at != null } : null,
  };
}

async function usableSequences(db: Db): Promise<Set<string>> {
  const rows = (await db
    .prepare("SELECT s.id FROM sequence s WHERE s.enabled = 1 AND EXISTS (SELECT 1 FROM sequence_step st WHERE st.sequence_id = s.id)")
    .all()) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

async function insertRun(db: Db, ruleId: string, leadId: string, eventId: string | null, outcome: "applied" | "skipped", reason: string | null, detail: unknown, nowMs: number) {
  await db.prepare(`
    INSERT INTO automation_run (id, rule_id, lead_id, event_id, outcome, skip_reason, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(generateUlid("arn", nowMs), ruleId, leadId, eventId, outcome, reason, detail ? JSON.stringify(detail) : null, nowMs);
}

/** Process one claimed event inside the caller's transaction. */
async function processEvent(db: Db, ev: AutomationEvent, rules: AutomationRule[], usable: Set<string>, nowMs: number): Promise<void> {
  const lead = await loadLeadSnapshot(db, ev.lead_id);
  if (!lead) return;
  const paused = (await db.prepare("SELECT automation_rules_paused AS p FROM desk_policy WHERE id = 1").get()) as { p: number } | undefined;
  const applied = (await db
    .prepare("SELECT DISTINCT rule_id FROM automation_run WHERE lead_id = ? AND outcome = 'applied'")
    .all(ev.lead_id)) as { rule_id: string }[];
  // "Apply to existing leads" targets one rule, whatever sits above it.
  const pool = ev.origin === "backfill" && ev.caused_by_rule_id ? rules.filter((r) => r.id === ev.caused_by_rule_id) : rules;
  const plan = planActions(ev, lead, pool, {
    globalPaused: Boolean(paused?.p),
    appliedRuleIds: new Set(applied.map((r) => r.rule_id)),
    usableSequenceIds: usable,
  });
  if (plan.outcome === "no_match") return;
  if (plan.outcome === "skipped") {
    await insertRun(db, plan.ruleId, ev.lead_id, ev.id, "skipped", plan.reason, null, nowMs);
    return;
  }

  const detail: Record<string, unknown> = {};
  if (plan.moveStageId) {
    const { updateLead } = await import("./crm.js");
    const r = await updateLead(db, ev.lead_id, { stageId: plan.moveStageId }, {
      origin: "automation",
      depth: ev.depth + 1,
      causedByRuleId: plan.ruleId,
    });
    if (!r.ok) throw new Error(`move failed: ${r.code}`);
    detail["movedTo"] = plan.moveStageId;
  }
  let enrollSkipped = plan.enrollSkipped;
  if (plan.enroll) {
    const { enrollLeadInSequence } = await import("./routes/sequences.js");
    const r = await enrollLeadInSequence(db, plan.enroll.sequenceId, ev.lead_id, `rule:${plan.ruleId}:${ev.id}`, {
      replace: plan.enroll.replace,
      supersedeWaiting: plan.enroll.supersedeWaiting,
      sourceRuleId: plan.ruleId,
      claimPriority: plan.enroll.claimPriority,
    });
    if (r.code === 201) {
      detail["enrolledIn"] = plan.enroll.sequenceId;
      if (r.body?.replacedEnrollmentId) detail["replaced"] = r.body.replacedEnrollmentId;
    } else {
      enrollSkipped = r.body?.error?.code ?? `status_${r.code}`;
    }
  }
  if (enrollSkipped) detail["enrollSkipped"] = enrollSkipped;
  if (!detail["movedTo"] && !detail["enrolledIn"]) {
    await insertRun(db, plan.ruleId, ev.lead_id, ev.id, "skipped", enrollSkipped ?? "nothing_to_do", null, nowMs);
    return;
  }
  await insertRun(db, plan.ruleId, ev.lead_id, ev.id, "applied", null, detail, nowMs);
}

/** Process every pending event. Safe to run concurrently with itself (each event is claimed). */
export async function drainAutomation(db: Db, nowMs = Date.now()): Promise<number> {
  let processed = 0;
  for (let round = 0; round < 1000; round++) {
    const batch = (await db
      .prepare("SELECT * FROM automation_event WHERE status = 'pending' ORDER BY rowid ASC LIMIT 50")
      .all()) as AutomationEvent[];
    if (batch.length === 0) break;
    const rules = await loadEnabledRules(db);
    const usable = await usableSequences(db);
    let progressed = false;
    for (const ev of batch) {
      try {
        const done = await db.transaction(async () => {
          const claim = await db
            .prepare("UPDATE automation_event SET status = 'done', processed_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'")
            .run(nowMs, ev.id);
          if (claim.changes !== 1) return false;
          await processEvent(db, ev, rules, usable, nowMs);
          return true;
        });
        if (done) {
          processed++;
          progressed = true;
        }
      } catch (err) {
        // Rolled back: the event is pending again. Count the attempt; give up after 5.
        progressed = true;
        await db
          .prepare(`
            UPDATE automation_event
            SET attempts = attempts + 1, last_error = ?,
                status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE status END,
                processed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE processed_at END
            WHERE id = ? AND status = 'pending'
          `)
          .run(String((err as Error)?.message ?? err).slice(0, 300), EVENT_MAX_ATTEMPTS, EVENT_MAX_ATTEMPTS, nowMs, ev.id)
          .catch(() => {});
      }
    }
    if (!progressed) break;
  }
  return processed;
}

const inflight = new WeakMap<Db, Promise<unknown>>();
/** Drain soon, after the current request committed. Never throws; one drain per Db at a time. */
export function scheduleDrain(db: Db): void {
  if (inflight.has(db)) {
    // A drain is running; run once more after it so events written meanwhile are not left for the sweep.
    const prev = inflight.get(db)!;
    const next = prev.then(() => drainAutomation(db)).catch(() => {}).finally(() => {
      if (inflight.get(db) === next) inflight.delete(db);
    });
    inflight.set(db, next);
    return;
  }
  const p = new Promise((r) => setImmediate(r))
    .then(() => drainAutomation(db))
    .catch(() => {})
    .finally(() => {
      if (inflight.get(db) === p) inflight.delete(db);
    });
  inflight.set(db, p);
}

/** Await a scheduled drain (tests). */
export async function automationIdle(db: Db): Promise<void> {
  while (inflight.has(db)) await inflight.get(db);
}

/* ------------------------------------------------------------------ sweep */

/** Close no-reply waits that are due, emitting sequence_finished_no_reply for each. */
export async function closeDueNoReplyWaits(db: Db, nowMs = Date.now(), limit = 200): Promise<number> {
  const due = (await db
    .prepare(`
      SELECT id, lead_id, sequence_id FROM sequence_enrollment
      WHERE no_reply_due_at IS NOT NULL AND status = 'active' AND no_reply_due_at <= ?
      ORDER BY no_reply_due_at ASC LIMIT ?
    `)
    .all(nowMs, limit)) as { id: string; lead_id: string; sequence_id: string }[];
  let closed = 0;
  for (const e of due) {
    await db.transaction(async () => {
      const r = await db
        .prepare(`
          UPDATE sequence_enrollment
          SET status = 'completed', stop_reason = 'no_reply', stopped_at = ?, no_reply_due_at = NULL
          WHERE id = ? AND status = 'active' AND no_reply_due_at IS NOT NULL AND replied_at IS NULL
        `)
        .run(nowMs, e.id);
      if (r.changes === 1) {
        closed++;
        await emitAutomationEvent(db, {
          type: "sequence_finished_no_reply",
          leadId: e.lead_id,
          sequenceId: e.sequence_id,
          enrollmentId: e.id,
          origin: "automation",
        }, nowMs);
      }
    });
  }
  return closed;
}

/** Once-a-minute work per account database (called from the app's sweeper). */
export async function automationTick(db: Db, nowMs = Date.now()): Promise<void> {
  await closeDueNoReplyWaits(db, nowMs);
  await drainAutomation(db, nowMs);
  await db.prepare("DELETE FROM automation_event WHERE status = 'done' AND processed_at < ?").run(nowMs - PRUNE_DONE_AFTER_MS);
  await db.prepare("DELETE FROM automation_run WHERE created_at < ?").run(nowMs - PRUNE_RUNS_AFTER_MS);
}

/* ------------------------------------------------------------------ inbound helpers */

/**
 * A customer message on an existing lead. Records `replied_at` on the active enrollment (so no
 * no-reply rule can fire after a real reply), closes a finished-and-waiting enrollment as
 * `replied`, and emits `lead_replied` when this is the first customer message after our last
 * outbound. Call before `last_inbound_at` is moved forward.
 */
/** How far a WhatsApp message timestamp may trail our ack time and still count as a reply. */
export const REPLY_CLOCK_SKEW_MS = 60_000;

export async function onCustomerMessage(
  db: Db,
  lead: { id: string; last_inbound_at: number | null; last_outbound_at: number | null },
  waTimestampMs: number,
  nowMs = Date.now()
): Promise<void> {
  await db.prepare(`
    UPDATE sequence_enrollment
    SET replied_at = COALESCE(replied_at, ?),
        no_reply_due_at = NULL,
        status = CASE WHEN last_step_sent_at IS NOT NULL THEN 'completed' ELSE status END,
        stop_reason = CASE WHEN last_step_sent_at IS NOT NULL THEN 'replied' ELSE stop_reason END,
        stopped_at = CASE WHEN last_step_sent_at IS NOT NULL THEN ? ELSE stopped_at END
    WHERE lead_id = ? AND status = 'active' AND started_at < ?
  `).run(waTimestampMs, nowMs, lead.id, waTimestampMs);

  // WhatsApp timestamps are whole seconds on WhatsApp's clock, while last_outbound_at is our
  // server's ms at ack time (after the send). A reply a second later can therefore look "older"
  // than our message; only a message clearly written before our send (history catch-up) is not a reply.
  const out = lead.last_outbound_at;
  if (out != null && waTimestampMs + REPLY_CLOCK_SKEW_MS > out && (lead.last_inbound_at == null || lead.last_inbound_at < out)) {
    await emitAutomationEvent(db, { type: "lead_replied", leadId: lead.id, origin: "inbound" }, nowMs);
  }
}
