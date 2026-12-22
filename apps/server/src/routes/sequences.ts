import type { Db } from "../db.js";
import type { FastifyPluginAsync } from "fastify";
import { nextDripOpen } from "../dripDays.js";
import { enrollmentSummaryText, generateUlid } from "@leaddesk/shared";
import { requireOperatorSession } from "../auth.js";
import { type DeskPolicy } from "../policy.js";
import { effectiveStopOnReply } from "../optOut.js";

import { invalidTemplateToken, renderTemplate, unfilledPlaceholders, type NameSource } from "../template.js";
import { getMediaMeta, mediaMetaMap, mediaToApi, type MediaMeta } from "./media.js";

type StepRow = { id: string; position: number; delay_seconds: number; body: string; media_id?: string | null };

/**
 * Step as the API returns it; `placeholders` lists "[…]" fill-ins still in the text (N14).
 * `media` is the image sent with the step (its text becomes the caption), or null.
 */
function stepToApi(s: StepRow, media?: Map<string, MediaMeta>) {
  const meta = s.media_id ? media?.get(s.media_id) : undefined;
  return {
    id: s.id,
    position: s.position,
    delaySeconds: s.delay_seconds,
    body: s.body,
    placeholders: unfilledPlaceholders(s.body),
    mediaId: meta ? meta.id : null,
    media: meta ? mediaToApi(meta) : null,
  };
}

async function stepsToApi(db: Db, steps: StepRow[]) {
  const media = await mediaMetaMap(db, steps.map((st) => st.media_id));
  return steps.map((st) => stepToApi(st, media));
}

/**
 * Per-sequence "stop when the lead replies": the stored setting (null = follow the desk
 * default) and what it resolves to right now.
 */
async function deskStopOnReply(db: Db): Promise<boolean> {
  const p = (await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get()) as DeskPolicy | undefined;
  return Boolean(p?.stop_sequence_on_reply ?? 1);
}
function stopOnReplyFields(stored: unknown, deskDefault: boolean) {
  const v = stored == null ? null : Boolean(stored);
  return { stopOnReply: v, effectiveStopOnReply: effectiveStopOnReply(v == null ? null : v ? 1 : 0, deskDefault), deskStopOnReply: deskDefault };
}
/** undefined = not sent; otherwise boolean or null; false result means invalid. */
function parseStopOnReply(v: unknown): { ok: true; value: boolean | null } | { ok: false } {
  if (v === null || typeof v === "boolean") return { ok: true, value: v };
  return { ok: false };
}
const STOP_ON_REPLY_INVALID = {
  error: { code: "validation", message: "stopOnReply must be true, false or null (null = use the desk default).", details: {} },
};

function placeholderWarnings(steps: { position: number; body: string }[]): string[] {
  const out: string[] = [];
  for (const st of steps) {
    const p = unfilledPlaceholders(st.body);
    if (p.length) out.push(`Step ${st.position + 1} still has ${p.join(", ")}: customers will receive this text exactly as written. Replace it with the real value before leads reach this step.`);
  }
  return out;
}

function validatePlaceholder(body: string): boolean {
  return invalidTemplateToken(body) === null;
}

export const sequencesRoutes: FastifyPluginAsync = async (app) => {
  // GET /sequences
  app.get("/sequences", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;

    const deskDefault = await deskStopOnReply(db);
    const rows = await db.prepare(`
      SELECT
        s.*,
        (SELECT COUNT(*) FROM sequence_step WHERE sequence_id = s.id) as step_count
      FROM sequence s
      ORDER BY s.created_at DESC
    `).all() as any[];

    return reply.code(200).send({
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        enabled: Boolean(r.enabled),
        stepCount: r.step_count,
        noReplyWaitHours: r.no_reply_wait_hours ?? 48,
        ...stopOnReplyFields(r.stop_on_reply, deskDefault),
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
    });
  });

  // POST /sequences
  app.post("/sequences", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const body = (request.body ?? {}) as { name?: string; noReplyWaitHours?: unknown; stopOnReply?: unknown };

    if (!body.name || !body.name.trim()) {
      return reply.code(400).send({
        error: { code: "validation", message: "name is required.", details: {} },
      });
    }
    const wait = body.noReplyWaitHours === undefined ? 48 : body.noReplyWaitHours;
    if (!Number.isInteger(wait) || (wait as number) < 1 || (wait as number) > 720) {
      return reply.code(400).send({
        error: { code: "validation", message: "noReplyWaitHours must be a whole number from 1 to 720.", details: {} },
      });
    }

    let stopOnReply: boolean | null = null;
    if (body.stopOnReply !== undefined) {
      const parsed = parseStopOnReply(body.stopOnReply);
      if (!parsed.ok) return reply.code(400).send(STOP_ON_REPLY_INVALID);
      stopOnReply = parsed.value;
    }

    const id = generateUlid("seq");
    const now = Date.now();
    const name = body.name.trim();

    await app.db.prepare(`
      INSERT INTO sequence (id, name, enabled, no_reply_wait_hours, stop_on_reply, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?)
    `).run(id, name, wait, stopOnReply == null ? null : stopOnReply ? 1 : 0, now, now);

    return reply.code(201).send({
      id,
      name,
      enabled: true,
      noReplyWaitHours: wait,
      ...stopOnReplyFields(stopOnReply, await deskStopOnReply(app.db)),
      steps: [],
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });
  });

  // GET /sequences/:sequenceId
  app.get("/sequences/:sequenceId", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { sequenceId } = request.params as { sequenceId: string };
    const db = app.db;

    const seq = await db.prepare("SELECT * FROM sequence WHERE id = ?").get(sequenceId) as any;
    if (!seq) {
      return reply.code(404).send({
        error: { code: "not_found", message: "Sequence not found.", details: {} },
      });
    }

    const steps = await db.prepare(`
      SELECT * FROM sequence_step
      WHERE sequence_id = ?
      ORDER BY position ASC
    `).all(sequenceId) as any[];

    return reply.code(200).send({
      id: seq.id,
      name: seq.name,
      enabled: Boolean(seq.enabled),
      noReplyWaitHours: seq.no_reply_wait_hours ?? 48,
      ...stopOnReplyFields(seq.stop_on_reply, await deskStopOnReply(db)),
      steps: await stepsToApi(db, steps),
      warnings: placeholderWarnings(steps),
      createdAt: new Date(seq.created_at).toISOString(),
      updatedAt: new Date(seq.updated_at).toISOString(),
    });
  });

  // PATCH /sequences/:sequenceId
  app.patch("/sequences/:sequenceId", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { sequenceId } = request.params as { sequenceId: string };
    const body = (request.body ?? {}) as { name?: string; enabled?: boolean; noReplyWaitHours?: unknown; stopOnReply?: unknown };
    const db = app.db;

    const seq = await db.prepare("SELECT * FROM sequence WHERE id = ?").get(sequenceId) as any;
    if (!seq) {
      return reply.code(404).send({
        error: { code: "not_found", message: "Sequence not found.", details: {} },
      });
    }

    if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) {
      return reply.code(400).send({
        error: { code: "validation", message: "name must be a non-empty string.", details: {} },
      });
    }
    if (
      body.noReplyWaitHours !== undefined &&
      (!Number.isInteger(body.noReplyWaitHours) || (body.noReplyWaitHours as number) < 1 || (body.noReplyWaitHours as number) > 720)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "noReplyWaitHours must be a whole number from 1 to 720.", details: {} },
      });
    }
    const newName = body.name !== undefined ? body.name.trim().slice(0, 200) : seq.name;
    const newEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : seq.enabled;
    const newWait = body.noReplyWaitHours !== undefined ? (body.noReplyWaitHours as number) : seq.no_reply_wait_hours ?? 48;
    let newStop: number | null = seq.stop_on_reply ?? null;
    if (body.stopOnReply !== undefined) {
      const parsed = parseStopOnReply(body.stopOnReply);
      if (!parsed.ok) return reply.code(400).send(STOP_ON_REPLY_INVALID);
      newStop = parsed.value == null ? null : parsed.value ? 1 : 0;
    }
    const now = Date.now();

    await db.transaction(async () => {
      await db.prepare(`
        UPDATE sequence
        SET name = ?, enabled = ?, no_reply_wait_hours = ?, stop_on_reply = ?, updated_at = ?
        WHERE id = ?
      `).run(newName, newEnabled, newWait, newStop, now, sequenceId);
      // Rules that start this sequence cannot work while it is off: turn them off and say why.
      if (seq.enabled && !newEnabled) await disableRulesForSequence(db, sequenceId, "sequence_disabled", now);
    });

    const steps = await db.prepare("SELECT * FROM sequence_step WHERE sequence_id = ? ORDER BY position ASC").all(sequenceId) as any[];

    return reply.code(200).send({
      id: sequenceId,
      name: newName,
      enabled: Boolean(newEnabled),
      noReplyWaitHours: newWait,
      ...stopOnReplyFields(newStop, await deskStopOnReply(db)),
      steps: await stepsToApi(db, steps),
      warnings: placeholderWarnings(steps),
      createdAt: new Date(seq.created_at).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });
  });

  // DELETE /sequences/:sequenceId
  app.delete("/sequences/:sequenceId", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { sequenceId } = request.params as { sequenceId: string };
    const db = app.db;

    const seq = await db.prepare("SELECT * FROM sequence WHERE id = ?").get(sequenceId) as any;
    if (!seq) {
      return reply.code(404).send({
        error: { code: "not_found", message: "Sequence not found.", details: {} },
      });
    }

    // 409 if any enrollment is active
    const active = await db.prepare("SELECT COUNT(*) as c FROM sequence_enrollment WHERE sequence_id = ? AND status = 'active'").get(sequenceId) as { c: number };
    if (active.c > 0) {
      return reply.code(409).send({
        error: { code: "active_enrollments", message: "Cannot delete sequence with active enrollments.", details: {} },
      });
    }

    // Past enrollments and sent steps reference this sequence (ON DELETE RESTRICT keeps the
    // send history intact). Deleting would fail with a foreign-key error, so say so clearly.
    const history = await db.prepare("SELECT COUNT(*) as c FROM sequence_enrollment WHERE sequence_id = ?").get(sequenceId) as { c: number };
    if (history.c > 0) {
      return reply.code(409).send({
        error: {
          code: "has_history",
          message: "This sequence has past enrollments and is kept for history. Disable it instead of deleting.",
          details: {},
        },
      });
    }

    await db.transaction(async () => {
      await db.prepare("DELETE FROM sequence_step WHERE sequence_id = ?").run(sequenceId);
      await db.prepare("DELETE FROM sequence WHERE id = ?").run(sequenceId);
      await disableRulesForSequence(db, sequenceId, "sequence_deleted", Date.now());
    });

    return reply.code(204).send();
  });

  // PUT /sequences/:sequenceId/steps
  app.put("/sequences/:sequenceId/steps", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { sequenceId } = request.params as { sequenceId: string };
    const body = (request.body ?? {}) as {
      steps?: Array<{ delaySeconds: number; body: string; mediaId?: string | null }>;
    };
    const db = app.db;

    const seq = await db.prepare("SELECT * FROM sequence WHERE id = ?").get(sequenceId) as any;
    if (!seq) {
      return reply.code(404).send({
        error: { code: "not_found", message: "Sequence not found.", details: {} },
      });
    }

    if (!Array.isArray(body.steps) || body.steps.length === 0) {
      return reply.code(400).send({
        error: { code: "validation", message: "steps array is required.", details: {} },
      });
    }

    if (body.steps.length > 10) {
      return reply.code(400).send({
        error: { code: "validation", message: "At most 10 steps allowed.", details: {} },
      });
    }


    for (let i = 0; i < body.steps.length; i++) {
      const step = body.steps[i]!;
      if (!step || typeof step.delaySeconds !== "number" || !Number.isFinite(step.delaySeconds) || step.delaySeconds < 0 || step.delaySeconds > 2592000) {
        return reply.code(400).send({
          error: { code: "validation", message: `Step ${i}: delaySeconds must be between 0 and 2592000 (30 days).`, details: {} },
        });
      }
      if (!step || typeof step.body !== "string" || !step.body.trim() || step.body.length > 4096) {
        return reply.code(400).send({
          error: { code: "validation", message: `Step ${i}: body must be between 1 and 4096 characters.`, details: {} },
        });
      }
      if (!validatePlaceholder(step.body)) {
        return reply.code(400).send({
          error: { code: "validation", message: `Step ${i}: only {{display_name}} and {{first_name}} placeholders are allowed.`, details: {} },
        });
      }
      if (step.mediaId !== undefined && step.mediaId !== null) {
        if (typeof step.mediaId !== "string" || !(await getMediaMeta(db, step.mediaId))) {
          return reply.code(400).send({
            error: { code: "validation", message: `Step ${i + 1}: the image was not found. Upload it again.`, details: {} },
          });
        }
      }
    }

    const now = Date.now();
    const newSteps = body.steps.map((st, i) => ({
      position: i,
      delay: Math.floor(st.delaySeconds),
      body: st.body.trim(),
      mediaId: typeof st.mediaId === "string" ? st.mediaId : null,
    }));
    const enrollmentCount = await db.prepare("SELECT COUNT(*) as c FROM sequence_enrollment WHERE sequence_id = ?").get(sequenceId) as { c: number };
    const inUse = enrollmentCount.c > 0;
    let requeued = 0;

    if (!inUse) {
      // Nobody has used it yet: replace the steps outright.
      await db.transaction(async () => {
        await db.prepare("DELETE FROM sequence_step WHERE sequence_id = ?").run(sequenceId);
        for (const st of newSteps) {
          await db.prepare(`
            INSERT INTO sequence_step (id, sequence_id, position, delay_seconds, body, media_id)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(generateUlid("stp"), sequenceId, st.position, st.delay, st.body, st.mediaId);
        }
        await db.prepare("UPDATE sequence SET updated_at = ? WHERE id = ?").run(now, sequenceId);
      });
    } else {
      // Leads are in it (bug N12: a typo or a "[price]" fill-in used to be locked in forever).
      // Steps keep their ids, so enrollments and sent history stay valid: text and timing are
      // edited in place, steps can be added at the end, and a removed step must not have been
      // reached by anyone. Unsent queued messages of an edited step get the new text.
      const existing = await db.prepare("SELECT * FROM sequence_step WHERE sequence_id = ? ORDER BY position ASC").all(sequenceId) as
        { id: string; position: number; delay_seconds: number; body: string; media_id: string | null }[];
      const removed = existing.filter((st) => st.position >= newSteps.length);
      if (removed.length) {
        const ids = removed.map((st) => st.id);
        const marks = ids.map(() => "?").join(",");
        const refs = await db.prepare(`
          SELECT (SELECT COUNT(*) FROM sequence_enrollment WHERE current_step_id IN (${marks}))
               + (SELECT COUNT(*) FROM outbound_queue WHERE step_id IN (${marks})) AS n
        `).get(...ids, ...ids) as { n: number };
        if (Number(refs.n) > 0) {
          return reply.code(409).send({
            error: {
              code: "steps_in_use",
              message: `Leads have already reached step ${removed[0]!.position + 1}${removed.length > 1 ? " or later" : ""}, so it can't be removed. You can still change the text and timing of every step, or add steps at the end. To retire a whole sequence, turn it off.`,
              details: { removablePositionsFrom: newSteps.length },
            },
          });
        }
      }
      const policy = await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
      await db.transaction(async () => {
        for (const st of removed) await db.prepare("DELETE FROM sequence_step WHERE id = ?").run(st.id);
        for (const st of newSteps) {
          const old = existing[st.position];
          if (!old) {
            await db.prepare(`
              INSERT INTO sequence_step (id, sequence_id, position, delay_seconds, body, media_id)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(generateUlid("stp"), sequenceId, st.position, st.delay, st.body, st.mediaId);
            continue;
          }
          const mediaChanged = (old.media_id ?? null) !== st.mediaId;
          if (old.body === st.body && old.delay_seconds === st.delay && !mediaChanged) continue;
          await db.prepare("UPDATE sequence_step SET delay_seconds = ?, body = ?, media_id = ? WHERE id = ?").run(st.delay, st.body, st.mediaId, old.id);
          if (mediaChanged && old.body === st.body) {
            // Unsent messages of this step get the new image (or lose the removed one).
            const changed = await db.prepare(`
              UPDATE outbound_queue SET media_id = ? WHERE step_id = ? AND status IN ('queued', 'needs_approval')
            `).run(st.mediaId, old.id);
            requeued += changed.changes;
          }
          if (old.body !== st.body) {
            const pending = await db.prepare(`
              SELECT q.id, l.display_name, l.name_is_placeholder FROM outbound_queue q JOIN lead l ON l.id = q.lead_id
              WHERE q.step_id = ? AND q.status IN ('queued', 'needs_approval')
            `).all(old.id) as { id: string; display_name: string; name_is_placeholder: number }[];
            for (const q of pending) {
              await db.prepare("UPDATE outbound_queue SET body = ?, media_id = ? WHERE id = ? AND status IN ('queued', 'needs_approval')")
                .run(renderStepBody(st.body, q, policy.name_fallback), st.mediaId, q.id);
              requeued++;
            }
          }
        }
        await db.prepare("UPDATE sequence SET updated_at = ? WHERE id = ?").run(now, sequenceId);
      });
    }

    const updatedSteps = await db.prepare("SELECT * FROM sequence_step WHERE sequence_id = ? ORDER BY position ASC").all(sequenceId) as any[];

    return reply.code(200).send({
      id: seq.id,
      name: seq.name,
      enabled: Boolean(seq.enabled),
      noReplyWaitHours: seq.no_reply_wait_hours ?? 48,
      steps: await stepsToApi(db, updatedSteps),
      inUse,
      updatedQueuedMessages: requeued,
      warnings: placeholderWarnings(updatedSteps),
      createdAt: new Date(seq.created_at).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });
  });

  // POST /sequences/:sequenceId/enrollments
  app.post("/sequences/:sequenceId/enrollments", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { sequenceId } = request.params as { sequenceId: string };
    const idempotencyKey = request.headers["idempotency-key"] as string | undefined;

    if (!idempotencyKey) {
      return reply.code(400).send({
        error: { code: "validation", message: "Idempotency-Key header is required.", details: {} },
      });
    }

    const body = (request.body ?? {}) as { leadId?: string; startAtStep?: unknown };
    if (typeof body.leadId !== "string" || !body.leadId) {
      return reply.code(400).send({
        error: { code: "validation", message: "leadId is required.", details: {} },
      });
    }
    const startAt = parseStartAtStep(body.startAtStep);
    if (startAt === "invalid") {
      return reply.code(400).send({
        error: { code: "validation", message: "startAtStep must be a whole number from 1.", details: {} },
      });
    }

    const result = await enrollLeadInSequence(app.db, sequenceId, body.leadId, idempotencyKey, {
      startAtPosition: startAt,
    });
    return reply.code(result.code).send(result.body);
  });

  // GET /enrollments
  app.get("/enrollments", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const query = (request.query ?? {}) as { leadId?: string; status?: string };
    const db = app.db;

    const conditions: string[] = [];
    const params: string[] = [];

    if (query.leadId) {
      conditions.push("e.lead_id = ?");
      params.push(query.leadId);
    }
    if (query.status) {
      conditions.push("e.status = ?");
      params.push(query.status);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT
        e.*,
        s.name as sequence_name,
        st.position as step_position,
        (SELECT COUNT(*) FROM sequence_step x WHERE x.sequence_id = e.sequence_id) as total_steps,
        (SELECT COUNT(*) FROM outbound_queue o WHERE o.enrollment_id = e.id AND o.status = 'sent') as steps_sent
      FROM sequence_enrollment e
      JOIN sequence s ON s.id = e.sequence_id
      LEFT JOIN sequence_step st ON st.id = e.current_step_id
      ${whereClause}
      ORDER BY e.started_at DESC, e.id DESC
    `;

    const rows = await db.prepare(sql).all(...params) as any[];

    return reply.code(200).send({
      items: rows.map((r) => ({
        id: r.id,
        sequenceId: r.sequence_id,
        sequenceName: r.sequence_name,
        leadId: r.lead_id,
        status: r.status,
        currentStepId: r.current_step_id,
        startedAt: new Date(r.started_at).toISOString(),
        stoppedAt: r.stopped_at ? new Date(r.stopped_at).toISOString() : null,
        // N18: why it ended, so a drip that stopped (lead replied, STOP, ...) does not just vanish.
        stopReason: r.stop_reason ?? null,
        completedAt: r.status === "completed" && r.stopped_at ? new Date(r.stopped_at).toISOString() : null,
        stepNumber: r.step_position == null ? null : Number(r.step_position) + 1,
        totalSteps: Number(r.total_steps ?? 0),
        stepsSent: Number(r.steps_sent ?? 0),
        summary: enrollmentSummaryText({
          status: r.status,
          stopReason: r.stop_reason ?? null,
          stepsSent: Number(r.steps_sent ?? 0),
          totalSteps: Number(r.total_steps ?? 0),
        }),
        // Automation rules: every step sent, waiting to see if the lead replies (still "active").
        waitingForReplyUntil:
          r.status === "active" && r.no_reply_due_at ? new Date(r.no_reply_due_at).toISOString() : null,
      })),
    });
  });

  // POST /enrollments/:enrollmentId/cancel
  app.post("/enrollments/:enrollmentId/cancel", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const { enrollmentId } = request.params as { enrollmentId: string };
    const db = app.db;

    const enr = await db.prepare("SELECT * FROM sequence_enrollment WHERE id = ?").get(enrollmentId) as any;
    if (!enr) {
      return reply.code(404).send({
        error: { code: "not_found", message: "Enrollment not found.", details: {} },
      });
    }
    if (enr.status !== "active") {
      return reply.code(409).send({
        error: { code: "conflict", message: `Enrollment is already ${enr.status}.`, details: {} },
      });
    }

    const now = Date.now();
    await db.transaction(async () => {
      await db.prepare(`
        UPDATE sequence_enrollment
        SET status = 'cancelled', stopped_at = ?, stop_reason = 'cancelled'
        WHERE id = ?
      `).run(now, enrollmentId);

      // Cancel current step's outbound row if still queued or needs_approval
      await db.prepare(`
        UPDATE outbound_queue
        SET status = 'cancelled'
        WHERE enrollment_id = ? AND status IN ('queued', 'needs_approval')
      `).run(enrollmentId);
    });

    return reply.code(200).send({
      id: enrollmentId,
      sequenceId: enr.sequence_id,
      leadId: enr.lead_id,
      status: "cancelled",
      currentStepId: enr.current_step_id,
      startedAt: new Date(enr.started_at).toISOString(),
      stoppedAt: new Date(now).toISOString(),
    });
  });
};

/**
 * Fill {{display_name}} / {{first_name}} (see ../template.ts). `lead` may be a plain name (old
 * callers) or the lead row, so leads still named after their phone get the fallback word.
 */
export function renderStepBody(template: string, lead: string | NameSource | null | undefined, fallback?: string | null): string {
  const source: NameSource = typeof lead === "object" && lead !== null ? lead : { display_name: lead ?? "", name_is_placeholder: 0 };
  return renderTemplate(template, source, fallback);
}

export interface RouteResult {
  code: number;
  body: any;
}

/**
 * Enroll a lead in a sequence: materializes step 0 into the outbound queue. Shared by the
 * dashboard route and the WhatsApp side panel. Idempotent on `idempotencyKey`.
 */
/** Turn off rules that start or watch a sequence that is gone / off (same transaction as the change). */
export async function disableRulesForSequence(db: Db, sequenceId: string, reason: string, now: number): Promise<number> {
  const r = await db.prepare(`
    UPDATE automation_rule SET enabled = 0, disabled_reason = ?, updated_at = ?
    WHERE enabled = 1 AND (enroll_sequence_id = ? OR trigger_sequence_id = ?)
  `).run(reason, now, sequenceId, sequenceId);
  return r.changes;
}

export interface EnrollOptions {
  /** Stop a running (mid-sequence) enrollment and start this one (rule "Stop it, start this one"). */
  replace?: boolean;
  /**
   * Close an enrollment that already sent every step and is only waiting out its no-reply window
   * (stop_reason 'superseded'). Default true: a new sequence always wins over a finished one.
   */
  supersedeWaiting?: boolean;
  sourceRuleId?: string | null;
  /** claim_priority for the first step (Welcome jumps ahead of older drip; still kind 'sequence'). */
  claimPriority?: number | null;
  /**
   * Re-enroll helper: begin at this step (0-based position; 1 = "Day 1"). That step goes out as
   * soon as the send rules allow (its own delay is skipped); later steps keep their gaps.
   */
  startAtPosition?: number | null;
}

/** Body field startAtStep (1-based) -> 0-based position; undefined when not given. */
export function parseStartAtStep(v: unknown): number | undefined | "invalid" {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 1000) return "invalid";
  return n - 1;
}

export async function enrollLeadInSequence(
  db: Db,
  sequenceId: string,
  leadId: string,
  idempotencyKey: string,
  opts: EnrollOptions = {}
): Promise<RouteResult> {
  const res = (code: number, body: any): RouteResult => ({ code, body });
  const now = Date.now();

  // Idempotency replay check
  const existingEnrollment = await db.prepare("SELECT * FROM sequence_enrollment WHERE idempotency_key = ?").get(idempotencyKey) as any;
  if (existingEnrollment) {
    return res(201, {
      id: existingEnrollment.id,
      sequenceId: existingEnrollment.sequence_id,
      leadId: existingEnrollment.lead_id,
      status: existingEnrollment.status,
      currentStepId: existingEnrollment.current_step_id,
      startedAt: new Date(existingEnrollment.started_at).toISOString(),
    });
  }

  const seq = await db.prepare("SELECT * FROM sequence WHERE id = ?").get(sequenceId) as any;
  if (!seq || !seq.enabled) {
    return res(409, {
      error: { code: "conflict", message: "Sequence not found or disabled.", details: {} },
    });
  }

  const startPosition = opts.startAtPosition ?? 0;
  const step0 = await db.prepare("SELECT * FROM sequence_step WHERE sequence_id = ? AND position = ?").get(sequenceId, startPosition) as any;
  if (!step0) {
    if (startPosition > 0) {
      return res(400, {
        error: { code: "invalid_step", message: `This sequence has no step ${startPosition + 1}.`, details: {} },
      });
    }
    return res(409, {
      error: { code: "no_steps", message: "Sequence has no steps configured.", details: {} },
    });
  }

  const lead = await db.prepare("SELECT * FROM lead WHERE id = ?").get(leadId) as any;
  if (!lead) {
    return res(404, {
      error: { code: "not_found", message: "Lead not found.", details: {} },
    });
  }
  if (lead.archived_at) {
    return res(409, {
      error: { code: "archived", message: "Lead is archived.", details: {} },
    });
  }

  if (lead.do_not_message) {
    return res(409, {
      error: { code: "do_not_message", message: "Lead has do_not_message set.", details: {} },
    });
  }

  // Check one active enrollment per lead across all sequences
  const existingActive = await db.prepare("SELECT * FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'").get(leadId) as any;
  const existingWaiting = Boolean(existingActive && existingActive.last_step_sent_at != null);
  const closeExisting = Boolean(existingActive && ((existingWaiting && opts.supersedeWaiting !== false) || opts.replace));
  if (existingActive && !closeExisting) {
    return res(409, {
      error: { code: "already_enrolled", message: "Lead already has an active sequence enrollment.", details: {} },
    });
  }

  const primaryPhone = await db.prepare("SELECT * FROM phone_identity WHERE lead_id = ? AND is_primary = 1").get(leadId) as any;
  if (!primaryPhone) {
    return res(400, {
      error: { code: "no_phone", message: "Lead has no primary phone.", details: {} },
    });
  }

  const policy = await db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
  const operator = await db.prepare("SELECT timezone FROM operator LIMIT 1").get() as { timezone: string } | undefined;
  const tz = operator?.timezone || "UTC";

  // Resuming later in the sequence: the chosen step goes out now (subject to quiet hours/caps).
  const earliestDueAt = now + (startPosition > 0 ? 0 : step0.delay_seconds * 1000);
  // Quiet hours, weekly off days and holidays (W1) move a drip message to the next open minute.
  const dueAt = nextDripOpen(earliestDueAt, policy, tz);

  const concreteBody = renderStepBody(step0.body, lead, policy.name_fallback);
  const enrollmentId = generateUlid("enr");
  const outboundId = generateUlid("out");
  const toJid = primaryPhone.wa_lid || primaryPhone.wa_jid || null;
  const needsResolve = toJid ? 0 : 1;
  const stepIdempotencyKey = `seq:${enrollmentId}:${step0.id}`;

  await db.transaction(async () => {
    if (closeExisting) {
      // Finished-and-waiting -> 'superseded'; running and replaced by a rule -> 'replaced'.
      await db.prepare(`
        UPDATE sequence_enrollment
        SET status = 'stopped', stopped_at = ?, stop_reason = ?, no_reply_due_at = NULL
        WHERE id = ? AND status = 'active'
      `).run(now, existingWaiting ? "superseded" : "replaced", existingActive.id);
      await db.prepare(`
        UPDATE outbound_queue SET status = 'cancelled', last_error = 'superseded'
        WHERE enrollment_id = ? AND status IN ('queued', 'needs_approval')
      `).run(existingActive.id);
    }
    await db.prepare(`
      INSERT INTO sequence_enrollment (
        id, sequence_id, lead_id, status, current_step_id, started_at, idempotency_key, source_rule_id
      ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
    `).run(enrollmentId, sequenceId, leadId, step0.id, now, idempotencyKey, opts.sourceRuleId ?? null);

    await db.prepare(`
      INSERT INTO outbound_queue (
        id, lead_id, phone_id, to_e164, to_jid, needs_resolve, body, kind, status,
        earliest_due_at, due_at, enrollment_id, step_id, idempotency_key, allow_during_quiet_hours, created_at, claim_priority, media_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sequence', 'queued', ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      outboundId,
      leadId,
      primaryPhone.id,
      primaryPhone.e164,
      toJid,
      needsResolve,
      concreteBody,
      earliestDueAt,
      dueAt,
      enrollmentId,
      step0.id,
      stepIdempotencyKey,
      now,
      opts.claimPriority ?? null,
      step0.media_id ?? null
    );
  });

  return res(201, {
    id: enrollmentId,
    sequenceId,
    leadId: leadId,
    ...(closeExisting ? { replacedEnrollmentId: existingActive.id } : {}),
    status: "active",
    currentStepId: step0.id,
    startedAt: new Date(now).toISOString(),
    ...(startPosition > 0 ? { startAtStep: startPosition + 1 } : {}),
  });
}
