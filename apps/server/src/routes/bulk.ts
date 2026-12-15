/**
 * Phase 2 (scale): bulk actions on many leads in one request, and bulk import.
 *
 *  POST /leads/bulk    { ids?: string[], filter?: BoardFilter, action, patch?, sequenceId? }
 *  POST /leads/import  { csv?: string, rows?: ImportRow[], dryRun?: boolean, stageId?: string,
 *                        existing?: "skip" | "update", runStageRules?: boolean }
 */
import type { FastifyPluginAsync } from "fastify";
import { generateUlid } from "@leaddesk/shared";
import { requireOperatorSession } from "../auth.js";
import type { Db } from "../db.js";
import { cancelActiveEnrollment, idsMatching, parseBoardFilter, updateLead } from "../crm.js";
import { enrollLeadInSequence } from "./sequences.js";
import { restoreLead } from "../leadRestore.js";
import { emitAutomationEvent, scheduleDrain } from "../automation.js";
import { parseAndNormalizePhone } from "../phone.js";
import { csvToImportRows, type ImportRow } from "../csv.js";
import { canonicalSource, ensureSourceOption, normalizeTags, setLeadTags, splitTagText, tagsFor } from "../leadSource.js";
import { applyLeadUpdate, planChanges, planLeadUpdate, type ExistingLead, type LeadUpdatePlan } from "../importUpdate.js";

export const BULK_MAX = 20_000;
export const IMPORT_MAX_ROWS = 10_000;
const CHUNK = 500;
const LIST_LIMIT = 200; // detailed skipped/duplicate/invalid entries returned

type BulkAction = "patch" | "archive" | "restore" | "enroll" | "cancelSequence";
const ACTIONS: BulkAction[] = ["patch", "archive", "restore", "enroll", "cancelSequence"];

const bad = (message: string, code = "validation") => ({ error: { code, message, details: {} } });

export async function archiveLead(db: Db, leadId: string, now: number): Promise<boolean> {
  const res = await db.prepare("UPDATE lead SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL").run(now, now, leadId);
  if (res.changes === 0) return false;
  await db.prepare("UPDATE outbound_queue SET status = 'cancelled', last_error = 'archived' WHERE lead_id = ? AND status IN ('queued', 'needs_approval')").run(leadId);
  await db.prepare("UPDATE sequence_enrollment SET status = 'cancelled', stopped_at = ?, stop_reason = 'archived' WHERE lead_id = ? AND status = 'active'").run(now, leadId);
  return true;
}

/** Normalise a phone from a spreadsheet: E.164, national (desk country), or digits with country code. */
export function normalizeImportPhone(raw: string, defaultCountry: string | null): string {
  const t = raw.trim().replace(/^'+/, ""); // Excel text prefix
  try {
    return parseAndNormalizePhone(t, defaultCountry).e164;
  } catch (err) {
    const digits = t.replace(/\D/g, "");
    if (!t.startsWith("+") && digits.length >= 11 && digits.length <= 15) {
      return parseAndNormalizePhone(`+${digits.replace(/^00/, "")}`, null).e164;
    }
    throw err;
  }
}

export const bulkRoutes: FastifyPluginAsync = async (app) => {
  app.post("/leads/bulk", { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    await requireOperatorSession(request, reply);
    const db = app.db;
    const body = (request.body ?? {}) as {
      ids?: unknown;
      filter?: Record<string, unknown>;
      action?: unknown;
      patch?: unknown;
      sequenceId?: unknown;
      runAutomations?: unknown;
    };
    const runAutomations = body.runAutomations !== false;
    const action = body.action as BulkAction;
    if (!ACTIONS.includes(action)) return reply.code(400).send(bad(`action must be one of ${ACTIONS.join(", ")}.`));
    if (action === "patch" && (!body.patch || typeof body.patch !== "object" || Array.isArray(body.patch))) {
      return reply.code(400).send(bad("patch must be an object of lead fields."));
    }
    if (action === "enroll" && typeof body.sequenceId !== "string") {
      return reply.code(400).send(bad("sequenceId is required for enroll."));
    }

    let ids: string[];
    if (Array.isArray(body.ids)) {
      if (body.ids.length === 0 || body.ids.some((x) => typeof x !== "string")) {
        return reply.code(400).send(bad("ids must be a non-empty array of lead ids."));
      }
      ids = [...new Set(body.ids as string[])];
    } else if (body.filter && typeof body.filter === "object") {
      ids = await idsMatching(db, parseBoardFilter(body.filter), BULK_MAX);
    } else {
      return reply.code(400).send(bad("Send ids or filter."));
    }
    if (ids.length > BULK_MAX) {
      return reply.code(400).send(bad(`At most ${BULK_MAX} leads per bulk action; narrow the filter.`, "too_many"));
    }

    const now = Date.now();
    let changed = 0;
    const skipped: { id: string; reason: string }[] = [];
    let skippedCount = 0;
    const skip = (id: string, reason: string) => {
      skippedCount++;
      if (skipped.length < LIST_LIMIT) skipped.push({ id, reason });
    };

    // Validate a patch once up front so a bad field fails the whole request, not 10k rows.
    if (action === "patch" && ids.length > 0) {
      const probe = await db.prepare("SELECT id FROM lead WHERE id = ?").get(ids[0]) as { id: string } | undefined;
      if (probe) {
        const dry = await db.transaction(async () => {
          const r = await updateLead(db, probe.id, body.patch);
          throw Object.assign(new Error("rollback"), { result: r });
        }).catch((e: { result?: Awaited<ReturnType<typeof updateLead>> }) => e.result);
        if (dry && !dry.ok && dry.status === 400) {
          return reply.code(400).send(bad(dry.message, dry.code));
        }
      }
    }

    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      await db.transaction(async () => {
        for (const id of chunk) {
          if (action === "patch") {
            const r = await updateLead(db, id, body.patch, { origin: "bulk", runAutomations });
            if (r.ok) changed++;
            else skip(id, r.code);
          } else if (action === "archive") {
            if (await archiveLead(db, id, now)) changed++;
            else skip(id, "not_found_or_archived");
          } else if (action === "restore") {
            // R1: archived leads back on the board (use filter.includeArchived to select them).
            const r = await restoreLead(db, id, now);
            if (r === "restored") changed++;
            else skip(id, r);
          } else if (action === "cancelSequence") {
            const r = await cancelActiveEnrollment(db, id);
            if (r.ok) changed++;
            else skip(id, r.code);
          } else {
            const r = await enrollLeadInSequence(db, body.sequenceId as string, id, `bulk:${now}:${body.sequenceId}:${id}`);
            if (r.code === 201) changed++;
            else skip(id, r.body?.error?.code ?? `status_${r.code}`);
          }
        }
      });
    }

    scheduleDrain(db);
    return reply.code(200).send({ matched: ids.length, changed, skippedCount, skipped });
  });

  app.post("/leads/import", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const operator = await requireOperatorSession(request, reply);
    const db = app.db;
    const body = (request.body ?? {}) as {
      csv?: unknown; rows?: unknown; dryRun?: unknown; stageId?: unknown; runNewLeadRules?: unknown;
      existing?: unknown; runStageRules?: unknown;
    };
    // Old leads from a spreadsheet should not all get a Welcome: new-lead rules are opt-in here.
    const runNewLeadRules = body.runNewLeadRules === true;
    // U1: phones already in LeadDesk are skipped (default) or their leads are updated from the row.
    if (body.existing !== undefined && body.existing !== "skip" && body.existing !== "update") {
      return reply.code(400).send(bad('existing must be "skip" or "update".'));
    }
    const updateExisting = body.existing === "update";
    const runStageRules = body.runStageRules === true;

    let rows: ImportRow[];
    let unknownColumns: string[] = [];
    if (typeof body.csv === "string") {
      const parsed = csvToImportRows(body.csv);
      if (!parsed.columns.includes("phone")) {
        return reply.code(400).send(bad("The CSV needs a phone column (phone, mobile or whatsapp)."));
      }
      rows = parsed.rows;
      unknownColumns = parsed.unknownColumns;
    } else if (Array.isArray(body.rows)) {
      rows = body.rows.filter((r): r is ImportRow => Boolean(r) && typeof r === "object");
    } else {
      return reply.code(400).send(bad("Send csv (text with a header row) or rows."));
    }
    if (rows.length === 0) return reply.code(400).send(bad("No rows to import."));
    if (rows.length > IMPORT_MAX_ROWS) {
      return reply.code(400).send(bad(`At most ${IMPORT_MAX_ROWS} rows per import; split the file.`, "too_many"));
    }

    const stages = await db.prepare("SELECT id, name FROM stage ORDER BY position ASC").all() as { id: string; name: string }[];
    if (stages.length === 0) return reply.code(400).send(bad("No stage available."));
    let defaultStageId = stages[0]!.id;
    if (body.stageId !== undefined) {
      if (typeof body.stageId !== "string" || !stages.some((s) => s.id === body.stageId)) {
        return reply.code(400).send(bad("Invalid stageId."));
      }
      defaultStageId = body.stageId;
    }
    const stageByName = new Map(stages.map((s) => [s.name.trim().toLowerCase(), s.id]));
    const stageIds = new Set(stages.map((s) => s.id));

    const invalid: { row: number; reason: string }[] = [];
    const duplicates: { row: number; phone: string; existingLeadId: string | null; archived?: boolean }[] = [];
    // U1: a stage name the desk does not have used to drop the row into the default stage silently.
    const unknownStages: { row: number; stage: string }[] = [];
    let unknownStageCount = 0;
    const unknownStageNames = new Set<string>();
    let invalidCount = 0;
    let duplicateCount = 0;
    // R1: duplicates whose existing lead is archived (restore them instead of re-importing).
    const archivedDuplicateIds = new Set<string>();
    const seen = new Map<string, number>();
    const toCreate: {
      row: number; e164: string; name: string | null; email: string | null; company: string | null; notes: string; stageId: string;
      explicitStageId: string | null; source: string | null; campaign: string | null; tags: string[];
    }[] = [];
    const newSources = new Set<string>();

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const rowNo = i + 2; // spreadsheet row number (header is row 1)
      const str = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
      const phoneRaw = str(r.phone, 40);
      if (!phoneRaw) {
        invalidCount++;
        if (invalid.length < LIST_LIMIT) invalid.push({ row: rowNo, reason: "missing phone" });
        continue;
      }
      let e164: string;
      try {
        e164 = normalizeImportPhone(phoneRaw, operator.default_country);
      } catch (err) {
        invalidCount++;
        if (invalid.length < LIST_LIMIT) invalid.push({ row: rowNo, reason: `invalid phone "${phoneRaw}": ${(err as Error).message}` });
        continue;
      }
      const email = str(r.email, 200) || null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        invalidCount++;
        if (invalid.length < LIST_LIMIT) invalid.push({ row: rowNo, reason: `invalid email "${email}"` });
        continue;
      }
      const tagsRaw = typeof r.tags === "string" ? splitTagText(r.tags) : Array.isArray(r.tags) ? r.tags : [];
      const tags = normalizeTags(tagsRaw);
      if (!tags) {
        invalidCount++;
        if (invalid.length < LIST_LIMIT) invalid.push({ row: rowNo, reason: "too many or too long tags (max 20 × 40 chars)" });
        continue;
      }
      const sourceRaw = str(r.source, 60);
      let source: string | null = null;
      if (sourceRaw) {
        source = await canonicalSource(db, sourceRaw);
        if (!source) {
          source = sourceRaw.replace(/\s+/g, " ");
          newSources.add(source);
        }
      }
      if (seen.has(e164)) {
        duplicateCount++;
        if (duplicates.length < LIST_LIMIT) duplicates.push({ row: rowNo, phone: e164, existingLeadId: null });
        continue;
      }
      seen.set(e164, rowNo);
      const stageRaw = str(r.stage, 100);
      const explicitStageId = stageRaw
        ? stageByName.get(stageRaw.replace(/\s+/g, " ").toLowerCase()) ?? (stageIds.has(stageRaw) ? stageRaw : null)
        : null;
      if (stageRaw && !explicitStageId) {
        unknownStageCount++;
        unknownStageNames.add(stageRaw);
        if (unknownStages.length < LIST_LIMIT) unknownStages.push({ row: rowNo, stage: stageRaw });
      }
      const stageId = explicitStageId ?? defaultStageId;
      toCreate.push({
        row: rowNo,
        e164,
        name: str(r.name, 200) || null,
        email,
        company: str(r.company, 200) || null,
        notes: str(r.notes, 10_000),
        stageId,
        explicitStageId,
        source,
        campaign: str(r.campaign, 120) || null,
        tags,
      });
    }

    // Existing leads with the same phone (checked in chunks).
    const existing = new Map<string, { leadId: string; archived: boolean }>();
    for (let i = 0; i < toCreate.length; i += 400) {
      const chunk = toCreate.slice(i, i + 400).map((c) => c.e164);
      const hits = await db
        .prepare(`SELECT p.e164, p.lead_id, l.archived_at, l.merged_into FROM phone_identity p JOIN lead l ON l.id = p.lead_id
                  WHERE p.e164 IN (${chunk.map(() => "?").join(", ")})`)
        .all(...chunk) as { e164: string; lead_id: string; archived_at: number | null; merged_into: string | null }[];
      for (const h of hits) existing.set(h.e164, { leadId: h.lead_id, archived: Boolean(h.archived_at) && !h.merged_into });
    }
    const matched: { c: (typeof toCreate)[number]; leadId: string }[] = [];
    const fresh = toCreate.filter((c) => {
      const hit = existing.get(c.e164);
      if (!hit) return true;
      duplicateCount++;
      if (hit.archived) archivedDuplicateIds.add(hit.leadId);
      else matched.push({ c, leadId: hit.leadId });
      if (duplicates.length < LIST_LIMIT) duplicates.push({ row: c.row, phone: c.e164, existingLeadId: hit.leadId, archived: hit.archived });
      return false;
    });

    // U1: plan updates for live leads (archived ones are offered for restore, not edited).
    const updates: { lead: ExistingLead; plan: LeadUpdatePlan; row: number }[] = [];
    const updated: { row: number; leadId: string; changes: string[] }[] = [];
    const kept: { row: number; leadId: string; fields: string[] }[] = [];
    let unchangedCount = 0;
    let keptCount = 0;
    let tagsDroppedCount = 0;
    let notesTooLongCount = 0;
    if (updateExisting && matched.length > 0) {
      const leads = new Map<string, ExistingLead & { merged_into: string | null }>();
      const ids = [...new Set(matched.map((m) => m.leadId))];
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        const rows = await db
          .prepare(`SELECT id, display_name, name_is_placeholder, email, company, notes, stage_id, source, campaign, merged_into
                    FROM lead WHERE id IN (${chunk.map(() => "?").join(", ")})`)
          .all(...chunk) as (ExistingLead & { merged_into: string | null })[];
        for (const r of rows) leads.set(r.id, r);
      }
      const tags = await tagsFor(db, ids);
      // Two rows for two numbers of the same lead: the second sees the first one's changes.
      const planned = new Map<string, { lead: ExistingLead; tags: string[] }>();
      for (const m of matched) {
        const base = leads.get(m.leadId);
        if (!base || base.merged_into) continue;
        const state = planned.get(m.leadId) ?? { lead: { ...base }, tags: [...(tags.get(m.leadId) ?? [])] };
        const source = m.c.source ? (await canonicalSource(db, m.c.source)) ?? m.c.source : null;
        const plan = planLeadUpdate(state.lead, state.tags, {
          name: m.c.name, email: m.c.email, company: m.c.company, notes: m.c.notes,
          explicitStageId: m.c.explicitStageId, source, campaign: m.c.campaign, tags: m.c.tags,
        });
        if (plan.tagsDropped) tagsDroppedCount++;
        if (plan.notesTooLong) notesTooLongCount++;
        if (plan.kept.length) {
          keptCount++;
          if (kept.length < LIST_LIMIT) kept.push({ row: m.c.row, leadId: m.leadId, fields: plan.kept });
        }
        if (!planChanges(plan)) {
          unchangedCount++;
          continue;
        }
        const changes: string[] = [];
        if (plan.displayName !== undefined) { state.lead.display_name = plan.displayName; state.lead.name_is_placeholder = 0; changes.push("name"); }
        for (const k of ["email", "company", "source", "campaign", "notes"] as const) {
          if (plan[k] !== undefined) { state.lead[k] = plan[k]!; changes.push(k); }
        }
        if (plan.stageId !== undefined) { state.lead.stage_id = plan.stageId; changes.push("stage"); }
        if (plan.addTags.length) { state.tags.push(...plan.addTags); changes.push("tags"); }
        planned.set(m.leadId, state);
        updates.push({ lead: state.lead, plan, row: m.c.row });
        if (updated.length < LIST_LIMIT) updated.push({ row: m.c.row, leadId: m.leadId, changes });
      }
    }
    const updatedLeadIds = new Set(updates.map((u) => u.lead.id));

    const dryRun = body.dryRun === true;
    let created = 0;
    if (!dryRun) {
      // Sources the file uses that the desk does not have yet are added to the list.
      const canonical = new Map<string, string>();
      for (const s of newSources) canonical.set(s.toLowerCase(), await ensureSourceOption(db, s));
      for (const c of fresh) if (c.source) c.source = canonical.get(c.source.toLowerCase()) ?? c.source;
      for (const u of updates) if (u.plan.source) u.plan.source = canonical.get(u.plan.source.toLowerCase()) ?? u.plan.source;
      const now = Date.now();
      for (let i = 0; i < fresh.length; i += CHUNK) {
        const chunk = fresh.slice(i, i + CHUNK);
        await db.transaction(async () => {
          for (const c of chunk) {
            // Same created_at would make the board order arbitrary; keep the file order.
            const at = now + created;
            const leadId = generateUlid("led");
            await db.prepare(`
              INSERT INTO lead (id, display_name, notes, stage_id, ai_enabled, require_approval, automation_paused, do_not_message,
                                archived_at, created_at, updated_at, stage_changed_at, email, company, name_is_placeholder,
                                source, campaign, created_via)
              VALUES (?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'import')
            `).run(leadId, c.name ?? c.e164, c.notes, c.stageId, at, at, at, c.email, c.company, c.name ? 0 : 1, c.source, c.campaign);
            if (c.tags.length) await setLeadTags(db, leadId, c.tags);
            await db.prepare(`
              INSERT INTO phone_identity (id, lead_id, e164, wa_jid, wa_lid, is_primary, created_at)
              VALUES (?, ?, ?, NULL, NULL, 1, ?)
            `).run(generateUlid("phn"), leadId, c.e164, at);
            if (runNewLeadRules) await emitAutomationEvent(db, { type: "lead_created", leadId, origin: "import" }, at);
            created++;
          }
        });
      }
    }

    let updatedCount = 0;
    if (!dryRun && updates.length > 0) {
      const now = Date.now();
      for (let i = 0; i < updates.length; i += CHUNK) {
        const chunk = updates.slice(i, i + CHUNK);
        await db.transaction(async () => {
          for (const u of chunk) await applyLeadUpdate(db, u.lead, u.plan, now, { runStageRules });
        });
      }
      updatedCount = updatedLeadIds.size;
    }

    if (!dryRun && (runNewLeadRules || (runStageRules && updates.some((u) => u.plan.stageId !== undefined)))) scheduleDrain(db);
    return reply.code(200).send({
      dryRun,
      total: rows.length,
      created: dryRun ? 0 : created,
      wouldCreate: fresh.length,
      duplicateCount,
      archivedDuplicateCount: archivedDuplicateIds.size,
      archivedDuplicateIds: [...archivedDuplicateIds].slice(0, BULK_MAX),
      invalidCount,
      existing: updateExisting ? "update" : "skip",
      updated: dryRun ? 0 : updatedCount,
      wouldUpdate: updatedLeadIds.size,
      unchangedCount,
      updatedRows: updated,
      keptCount,
      kept,
      tagsDroppedCount,
      notesTooLongCount,
      unknownStageCount,
      unknownStageNames: [...unknownStageNames].slice(0, 50),
      unknownStages,
      duplicates,
      invalid,
      unknownColumns,
      newSources: [...newSources],
    });
  });
};
