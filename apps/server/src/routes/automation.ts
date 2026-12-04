/**
 * Automation rules API (docs/grok-bug-fixing/AUTOMATION.md). All routes need an operator session.
 *
 *   GET    /automation-rules                 list in order, 7-day stats, paused flag
 *   GET    /automation-rules/templates       the four starter rules, pre-filled for this desk
 *   POST   /automation-rules                 create -> { rule, warnings }
 *   PATCH  /automation-rules/:id             update / toggle -> { rule, warnings }
 *   DELETE /automation-rules/:id             delete (run history is kept)
 *   POST   /automation-rules/reorder         { ids }
 *   POST   /automation-rules/validate        { rule, id? } -> { errors, warnings }
 *   GET    /automation-rules/:id/backfill-preview?days=7 -> { count, startsSequence, dailyAutomatedCap }
 *   POST   /automation-rules/:id/backfill    { days? } -> { queued }
 *   GET    /automation-runs                  ?ruleId&leadId&outcome&cursor&limit
 */
import type { FastifyPluginAsync } from "fastify";
import { requireOperatorSession } from "../auth.js";
import type { Db } from "../db.js";
import { ruleFromRow, scheduleDrain, type AutomationRule, type RuleRow } from "../automation.js";
import { getRule, insertRule, parseRuleBody, updateRule, validateRule } from "../automationRules.js";

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const fail = (code: string, message: string, details: Record<string, unknown> = {}) => ({ error: { code, message, details } });

export function ruleToApi(r: AutomationRule, stats?: { applied: number; skipped: number; lastAppliedAt: number | null }) {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    position: r.position,
    trigger: { type: r.triggerType, stageId: r.triggerStageId, sequenceId: r.triggerSequenceId },
    conditions: r.conditions,
    actions: {
      moveStageId: r.moveStageId,
      enroll: r.enrollSequenceId ? { sequenceId: r.enrollSequenceId, ifEnrolled: r.ifEnrolled } : null,
    },
    runLimit: r.runLimit,
    disabledReason: r.disabledReason,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    ...(stats ? { stats7d: { applied: stats.applied, skipped: stats.skipped, lastAppliedAt: iso(stats.lastAppliedAt) } } : {}),
  };
}

const BACKFILL_MAX = 20000;

/** Leads "Apply to existing leads" would queue for a rule (same SQL for preview and run). */
function backfillWhere(r: AutomationRule, days: number, nowMs: number): { sql: string; args: unknown[] } | null {
  const where = ["l.archived_at IS NULL", "l.merged_into IS NULL"];
  const args: unknown[] = [];
  if (r.triggerType === "lead_created") {
    where.push("l.created_at >= ?");
    args.push(nowMs - days * 86400_000);
    where.push("NOT EXISTS (SELECT 1 FROM sequence_enrollment e WHERE e.lead_id = l.id)");
    where.push("NOT EXISTS (SELECT 1 FROM outbound_queue q WHERE q.lead_id = l.id)");
  } else if (r.triggerType === "stage_entered" && r.triggerStageId) {
    where.push("l.stage_id = ?");
    args.push(r.triggerStageId);
  } else {
    return null;
  }
  const c = r.conditions;
  if (c.stageIds?.length) {
    where.push(`l.stage_id IN (${c.stageIds.map(() => "?").join(", ")})`);
    args.push(...c.stageIds);
  }
  if (c.sources?.length) {
    where.push(`LOWER(COALESCE(l.source, '')) IN (${c.sources.map(() => "?").join(", ")})`);
    args.push(...c.sources.map((s) => s.toLowerCase()));
  }
  if (c.createdVia?.length) {
    where.push(`l.created_via IN (${c.createdVia.map(() => "?").join(", ")})`);
    args.push(...c.createdVia);
  }
  // Never queue twice: leads this rule already applied to, or already waiting in a backfill.
  where.push("NOT EXISTS (SELECT 1 FROM automation_run ar WHERE ar.rule_id = ? AND ar.lead_id = l.id AND ar.outcome = 'applied')");
  args.push(r.id);
  where.push("NOT EXISTS (SELECT 1 FROM automation_event ae WHERE ae.lead_id = l.id AND ae.status = 'pending' AND ae.caused_by_rule_id = ? AND ae.origin = 'backfill')");
  args.push(r.id);
  return { sql: where.join(" AND "), args };
}

function parseDays(v: unknown): number {
  const n = Number(v ?? 7);
  return Number.isFinite(n) ? Math.min(30, Math.max(1, Math.round(n))) : 7;
}

async function rulesWithStats(db: Db, nowMs: number) {
  const rows = (await db.prepare("SELECT * FROM automation_rule ORDER BY position ASC, created_at ASC").all()) as RuleRow[];
  const since = nowMs - 7 * 86400_000;
  const stats = (await db
    .prepare(`
      SELECT rule_id,
        SUM(CASE WHEN outcome = 'applied' THEN 1 ELSE 0 END) AS applied,
        SUM(CASE WHEN outcome = 'skipped' THEN 1 ELSE 0 END) AS skipped,
        MAX(CASE WHEN outcome = 'applied' THEN created_at END) AS last_applied
      FROM automation_run WHERE created_at >= ? GROUP BY rule_id
    `)
    .all(since)) as { rule_id: string; applied: number; skipped: number; last_applied: number | null }[];
  const byRule = new Map(stats.map((s) => [s.rule_id, s]));
  return rows.map((row) => {
    const s = byRule.get(row.id);
    return ruleToApi(ruleFromRow(row), { applied: Number(s?.applied ?? 0), skipped: Number(s?.skipped ?? 0), lastAppliedAt: s?.last_applied ?? null });
  });
}

export const automationRoutes: FastifyPluginAsync = async (app) => {
  app.get("/automation-rules", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const now = Date.now();
    const paused = (await db.prepare("SELECT automation_rules_paused AS p FROM desk_policy WHERE id = 1").get()) as { p: number } | undefined;
    const today = now - 86400_000;
    const actionsToday = (await db.prepare("SELECT COUNT(*) AS n FROM automation_run WHERE outcome = 'applied' AND created_at >= ?").get(today)) as { n: number };
    return reply.send({ items: await rulesWithStats(db, now), paused: Boolean(paused?.p), actionsLast24h: Number(actionsToday.n) });
  });

  app.get("/automation-rules/templates", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const stages = (await db.prepare("SELECT id, name FROM stage ORDER BY position").all()) as { id: string; name: string }[];
    const seqs = (await db.prepare("SELECT id, name FROM sequence WHERE enabled = 1").all()) as { id: string; name: string }[];
    const stage = (re: RegExp) => stages.find((s) => re.test(s.name))?.id ?? null;
    const seq = (re: RegExp) => seqs.find((s) => re.test(s.name))?.id ?? null;
    const newS = stage(/^new$/i), contacted = stage(/contacted/i), waiting = stage(/waiting/i), demo = stage(/demo/i);
    const welcome = seq(/welcome/i), demoInvite = seq(/demo/i), fee = seq(/fee/i);
    const only = (...ids: (string | null)[]) => ids.filter((x): x is string => Boolean(x));
    return reply.send({
      items: [
        {
          key: "welcome",
          name: "New enquiry → Welcome",
          trigger: { type: "lead_created" },
          conditions: { createdVia: ["inbound", "manual"] },
          actions: { moveStageId: null, enroll: { sequenceId: welcome, ifEnrolled: "skip" } },
          runLimit: "once_per_lead",
        },
        {
          key: "stage_sequence",
          name: "Demo attended → Fee reminder",
          trigger: { type: "stage_entered", stageId: demo },
          conditions: {},
          actions: { moveStageId: null, enroll: { sequenceId: fee, ifEnrolled: "replace" } },
          runLimit: "once_per_lead",
        },
        {
          key: "no_reply",
          name: "Demo invite unanswered → Waiting + Fee reminder",
          trigger: { type: "sequence_finished_no_reply", sequenceId: demoInvite },
          conditions: { stageIds: only(newS, contacted, waiting) },
          actions: { moveStageId: waiting, enroll: fee ? { sequenceId: fee, ifEnrolled: "skip" } : null },
          runLimit: "once_per_lead",
        },
        {
          key: "replied",
          name: "Replied → Contacted",
          trigger: { type: "lead_replied" },
          conditions: { stageIds: only(newS, waiting) },
          actions: { moveStageId: contacted, enroll: null },
          runLimit: "every_time",
        },
      ],
    });
  });

  app.post("/automation-rules/validate", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const body = (request.body ?? {}) as { rule?: unknown; id?: unknown };
    const base = typeof body.id === "string" ? await getRule(app.db, body.id) : null;
    const parsed = parseRuleBody(body.rule, base ?? undefined);
    if (!parsed.ok) return reply.send({ errors: [parsed.error], warnings: [] });
    return reply.send(await validateRule(app.db, parsed.draft, base?.id));
  });

  app.post("/automation-rules", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const parsed = parseRuleBody(request.body);
    if (!parsed.ok) return reply.code(400).send(fail("validation", parsed.error));
    const v = await validateRule(db, parsed.draft);
    if (v.errors.length) return reply.code(400).send(fail("validation", v.errors[0]!, { errors: v.errors, warnings: v.warnings }));
    const rule = await insertRule(db, parsed.draft);
    return reply.code(201).send({ rule: ruleToApi(rule), warnings: v.warnings });
  });

  app.patch("/automation-rules/:id", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const { id } = request.params as { id: string };
    const base = await getRule(db, id);
    if (!base) return reply.code(404).send(fail("not_found", "Rule not found."));
    const parsed = parseRuleBody(request.body, base);
    if (!parsed.ok) return reply.code(400).send(fail("validation", parsed.error));
    const v = await validateRule(db, parsed.draft, id);
    // A rule that stays off may be saved with problems (e.g. its sequence is off); turning it on may not.
    if (v.errors.length && parsed.draft.enabled) {
      return reply.code(400).send(fail("validation", v.errors[0]!, { errors: v.errors, warnings: v.warnings }));
    }
    const rule = await updateRule(db, id, parsed.draft);
    return reply.send({ rule: ruleToApi(rule), warnings: v.warnings });
  });

  app.delete("/automation-rules/:id", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const { id } = request.params as { id: string };
    const r = await db.transaction(async () => {
      await db.prepare("DELETE FROM automation_event WHERE status = 'pending' AND origin = 'backfill' AND caused_by_rule_id = ?").run(id);
      return db.prepare("DELETE FROM automation_rule WHERE id = ?").run(id);
    });
    if (!r.changes) return reply.code(404).send(fail("not_found", "Rule not found."));
    return reply.code(204).send();
  });

  app.post("/automation-rules/reorder", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const ids = (request.body as { ids?: unknown } | null)?.ids;
    const all = ((await db.prepare("SELECT id FROM automation_rule").all()) as { id: string }[]).map((r) => r.id);
    if (!Array.isArray(ids) || ids.length !== all.length || new Set(ids).size !== ids.length || !ids.every((x) => all.includes(x as string))) {
      return reply.code(400).send(fail("validation", "ids must list every rule exactly once."));
    }
    const now = Date.now();
    await db.transaction(async () => {
      for (let i = 0; i < ids.length; i++) await db.prepare("UPDATE automation_rule SET position = ?, updated_at = ? WHERE id = ?").run(i, now, ids[i]);
    });
    return reply.send({ items: await rulesWithStats(db, now) });
  });

  app.get("/automation-rules/:id/backfill-preview", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const { id } = request.params as { id: string };
    const rule = await getRule(db, id);
    if (!rule) return reply.code(404).send(fail("not_found", "Rule not found."));
    const w = backfillWhere(rule, parseDays((request.query as { days?: unknown }).days), Date.now());
    if (!w) return reply.code(400).send(fail("validation", "Only “new lead” and “enters a stage” rules can be applied to existing leads."));
    const row = (await db.prepare(`SELECT COUNT(*) AS n FROM lead l WHERE ${w.sql}`).get(...w.args)) as { n: number };
    const policy = (await db.prepare("SELECT daily_automated_cap FROM desk_policy WHERE id = 1").get()) as { daily_automated_cap: number } | undefined;
    // Sends only happen when the rule starts a sequence; the cap lets the page say how many days it takes.
    return reply.send({
      count: Math.min(Number(row.n), BACKFILL_MAX),
      startsSequence: Boolean(rule.enrollSequenceId),
      dailyAutomatedCap: policy?.daily_automated_cap ?? 80,
    });
  });

  app.post("/automation-rules/:id/backfill", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const { id } = request.params as { id: string };
    const rule = await getRule(db, id);
    if (!rule) return reply.code(404).send(fail("not_found", "Rule not found."));
    if (!rule.enabled) return reply.code(409).send(fail("conflict", "Turn the rule on first."));
    const now = Date.now();
    const w = backfillWhere(rule, parseDays((request.body as { days?: unknown } | null)?.days), now);
    if (!w) return reply.code(400).send(fail("validation", "Only “new lead” and “enters a stage” rules can be applied to existing leads."));
    const r = await db.prepare(`
      INSERT INTO automation_event (id, type, lead_id, stage_id, origin, caused_by_rule_id, depth, status, created_at)
      SELECT 'aev_' || lower(hex(randomblob(12))), ?, l.id, ?, 'backfill', ?, 0, 'pending', ?
      FROM lead l WHERE ${w.sql}
      ORDER BY l.created_at ASC
      LIMIT ${BACKFILL_MAX}
    `).run(rule.triggerType, rule.triggerType === "stage_entered" ? rule.triggerStageId : null, rule.id, now, ...w.args);
    scheduleDrain(db);
    return reply.send({ queued: r.changes });
  });

  app.get("/automation-runs", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const q = request.query as { ruleId?: string; leadId?: string; outcome?: string; cursor?: string; limit?: string };
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.ruleId) { where.push("ar.rule_id = ?"); args.push(q.ruleId); }
    if (q.leadId) { where.push("ar.lead_id = ?"); args.push(q.leadId); }
    if (q.outcome === "applied" || q.outcome === "skipped") { where.push("ar.outcome = ?"); args.push(q.outcome); }
    if (q.cursor && /^\d+$/.test(q.cursor)) { where.push("ar.rowid < ?"); args.push(Number(q.cursor)); }
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const rows = (await db
      .prepare(`
        SELECT ar.rowid AS rid, ar.*, r.name AS rule_name, l.display_name AS lead_name
        FROM automation_run ar
        LEFT JOIN automation_rule r ON r.id = ar.rule_id
        LEFT JOIN lead l ON l.id = ar.lead_id
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY ar.rowid DESC LIMIT ?
      `)
      .all(...args, limit + 1)) as any[];
    const page = rows.slice(0, limit);
    return reply.send({
      items: page.map((r) => ({
        id: r.id,
        ruleId: r.rule_id,
        ruleName: r.rule_name ?? "(deleted rule)",
        leadId: r.lead_id,
        leadName: r.lead_name ?? null,
        outcome: r.outcome,
        skipReason: r.skip_reason,
        detail: r.detail_json ? JSON.parse(r.detail_json) : null,
        at: iso(r.created_at),
      })),
      nextCursor: rows.length > limit ? String(page[page.length - 1].rid) : null,
    });
  });
};
