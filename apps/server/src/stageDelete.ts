import type { Db } from "./db.js";

/**
 * Removing a pipeline stage (2026-12-10 complaint, packers & movers). Before this there was no
 * way to delete a stage at all: lead.stage_id references stage(id), so a stale or duplicate
 * column stayed on the board, in the WhatsApp side panel and in the import / rule pickers forever.
 *
 * Rules:
 * - The last remaining stage cannot be deleted (new and inbound leads need a first stage).
 * - If any lead (active or archived) is in the stage, `moveToStageId` is required; those leads
 *   are moved there in the same transaction. The move is a cleanup, not a sales step: it does
 *   not fire "Lead enters a stage" rules (no drip blast to hundreds of old leads), but it stamps
 *   stage_changed_at so "days in stage" restarts for active leads.
 * - Enabled automation rules that use the stage (trigger, move-to, or an "Only if" stage) are
 *   turned off with disabled_reason 'stage_deleted' so they show "Needs attention" instead of
 *   silently never matching. Rule validation already refuses re-enabling with a missing stage.
 * - Remaining positions are compacted to 0..n-1 (stage keeps UNIQUE(pipeline_id, position)).
 */

export interface StageRuleUse {
  id: string;
  name: string;
  enabled: boolean;
  uses: ("trigger" | "move" | "condition")[];
}

export interface StageUsage {
  id: string;
  name: string;
  leads: number;
  archivedLeads: number;
  stageCount: number;
  rules: StageRuleUse[];
}

type Fail = { ok: false; code: number; error: string; message: string; details?: Record<string, unknown> };

/** Same text, ignoring case and repeated spaces: "Quote  sent" and "quote sent" clash. */
export function stageNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Another stage already has this name (case-insensitive)? Returns that stage. */
export async function stageNameTaken(db: Db, name: string, exceptId?: string): Promise<{ id: string; name: string } | null> {
  const key = stageNameKey(name);
  const rows = (await db.prepare("SELECT id, name FROM stage").all()) as { id: string; name: string }[];
  return rows.find((r) => r.id !== exceptId && stageNameKey(r.name) === key) ?? null;
}

function ruleUses(row: { trigger_stage_id: string | null; move_stage_id: string | null; conditions_json: string | null }, stageId: string) {
  const uses: StageRuleUse["uses"] = [];
  if (row.trigger_stage_id === stageId) uses.push("trigger");
  if (row.move_stage_id === stageId) uses.push("move");
  try {
    const c = JSON.parse(row.conditions_json || "{}") as { stageIds?: unknown };
    if (Array.isArray(c.stageIds) && c.stageIds.includes(stageId)) uses.push("condition");
  } catch {
    /* bad JSON: not ours to fix here */
  }
  return uses;
}

export async function stageUsage(db: Db, stageId: string): Promise<StageUsage | null> {
  const stage = (await db.prepare("SELECT id, name FROM stage WHERE id = ?").get(stageId)) as { id: string; name: string } | undefined;
  if (!stage) return null;
  const counts = (await db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
            COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archived
     FROM lead WHERE stage_id = ?`,
  ).get(stageId)) as { active: number; archived: number };
  const total = (await db.prepare("SELECT COUNT(*) AS n FROM stage").get()) as { n: number };
  const ruleRows = (await db.prepare(
    "SELECT id, name, enabled, trigger_stage_id, move_stage_id, conditions_json FROM automation_rule ORDER BY position",
  ).all()) as { id: string; name: string; enabled: number; trigger_stage_id: string | null; move_stage_id: string | null; conditions_json: string | null }[];
  const rules: StageRuleUse[] = [];
  for (const r of ruleRows) {
    const uses = ruleUses(r, stageId);
    if (uses.length) rules.push({ id: r.id, name: r.name, enabled: !!r.enabled, uses });
  }
  return {
    id: stage.id,
    name: stage.name,
    leads: Number(counts.active),
    archivedLeads: Number(counts.archived),
    stageCount: Number(total.n),
    rules,
  };
}

export interface DeleteStageResult {
  ok: true;
  deleted: { id: string; name: string };
  movedLeads: number;
  movedTo: { id: string; name: string } | null;
  rulesDisabled: { id: string; name: string }[];
}

export async function deleteStage(
  db: Db,
  stageId: string,
  moveToStageId: string | null | undefined,
  now = Date.now(),
): Promise<DeleteStageResult | Fail> {
  const usage = await stageUsage(db, stageId);
  if (!usage) return { ok: false, code: 404, error: "not_found", message: "Stage not found." };
  if (usage.stageCount <= 1) {
    return { ok: false, code: 409, error: "last_stage", message: "This is the only stage. Add another stage before deleting it." };
  }
  const inStage = usage.leads + usage.archivedLeads;
  let target: { id: string; name: string } | null = null;
  if (moveToStageId != null && moveToStageId !== "") {
    if (typeof moveToStageId !== "string" || moveToStageId === stageId) {
      return { ok: false, code: 400, error: "validation", message: "Pick a different stage to move the leads to." };
    }
    target = ((await db.prepare("SELECT id, name FROM stage WHERE id = ?").get(moveToStageId)) as { id: string; name: string } | undefined) ?? null;
    if (!target) return { ok: false, code: 400, error: "validation", message: "The stage to move the leads to does not exist." };
  }
  if (inStage > 0 && !target) {
    return {
      ok: false,
      code: 409,
      error: "stage_has_leads",
      message: `“${usage.name}” still has ${inStage.toLocaleString("en-IN")} lead${inStage === 1 ? "" : "s"}${usage.archivedLeads ? ` (${usage.archivedLeads.toLocaleString("en-IN")} archived)` : ""}. Choose a stage to move them to.`,
      details: { leads: usage.leads, archivedLeads: usage.archivedLeads },
    };
  }

  const toDisable = usage.rules.filter((r) => r.enabled);
  let moved = 0;
  await db.transaction(async () => {
    if (target && inStage > 0) {
      const r = await db.prepare(
        "UPDATE lead SET stage_id = ?, stage_changed_at = CASE WHEN archived_at IS NULL THEN ? ELSE stage_changed_at END, updated_at = ? WHERE stage_id = ?",
      ).run(target.id, now, now, stageId);
      moved = Number(r.changes);
    }
    for (const r of toDisable) {
      await db.prepare("UPDATE automation_rule SET enabled = 0, disabled_reason = 'stage_deleted', updated_at = ? WHERE id = ?").run(now, r.id);
    }
    await db.prepare("DELETE FROM stage WHERE id = ?").run(stageId);
    const rest = (await db.prepare("SELECT id, position FROM stage ORDER BY position ASC").all()) as { id: string; position: number }[];
    for (let i = 0; i < rest.length; i++) {
      if (Number(rest[i]!.position) !== i) await db.prepare("UPDATE stage SET position = ? WHERE id = ?").run(i, rest[i]!.id);
    }
  });
  return {
    ok: true,
    deleted: { id: usage.id, name: usage.name },
    movedLeads: moved,
    movedTo: target,
    rulesDisabled: toDisable.map((r) => ({ id: r.id, name: r.name })),
  };
}
