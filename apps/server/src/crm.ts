/**
 * CRM board helpers shared by the dashboard routes (operator session) and the WhatsApp
 * side-panel routes (extension device token).
 */
import type { Db } from "./db.js";
import { emitAutomationEvent, scheduleDrain, type Origin } from "./automation.js";
import { enrollmentSummaryText, generateUlid } from "@leaddesk/shared";
import { parseAndNormalizePhone } from "./phone.js";
import { clockFor, followUpClock, followUpCondition, followUpCounts, parseFollowUpAt, parseFollowUpNote, parseFollowUpScope, decodeFollowUpCursor, encodeFollowUpCursor, type FollowUpClock, type FollowUpScope } from "./followUp.js";
import { mergeNotes, NotesConflictError, parseNotesConcurrency } from "./leadNotes.js";
import { addLeadTags, canonicalSource, normalizeTags, removeLeadTags, setLeadTags, tagsFor } from "./leadSource.js";

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> };

const fail = (status: number, code: string, message: string) =>
  ({ ok: false, status, code, message }) as const;

export interface StageWithCount {
  id: string;
  name: string;
  position: number;
  count: number;
}

export interface LeadCard {
  id: string;
  displayName: string;
  email: string | null;
  company: string | null;
  notes: string;
  stageId: string;
  stageName: string;
  aiEnabled: boolean;
  requireApproval: boolean;
  automationPaused: boolean;
  doNotMessage: boolean;
  /** Why messaging is off: 'opt_out_keyword' (the customer sent STOP) or 'operator'. */
  doNotMessageReason: string | null;
  /** The contact's WhatsApp name, as last seen. */
  waContactName: string | null;
  /** True when WhatsApp hides this contact's phone number (@lid only). */
  hiddenNumber: boolean;
  /** Where the lead came from (an option of the desk's Source list), campaign and tags. */
  source: string | null;
  campaign: string | null;
  tags: string[];
  /** Another lead that looks like the same person (N3); merge or dismiss. */
  possibleDuplicateOf: string | null;
  /** When the team should get back to this lead (ISO), and what about. null = none planned. */
  followUpAt: string | null;
  followUpNote: string | null;
  archivedAt: string | null;
  primaryPhone: string | null;
  waJid: string | null;
  waLid: string | null;
  createdAt: string;
  updatedAt: string;
  stageChangedAt: string;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  enrollment: {
    id: string;
    sequenceId: string;
    sequenceName: string;
    stepNumber: number | null;
    totalSteps: number;
  } | null;
  /**
   * N18: the most recent sequence that ended (stopped / completed / cancelled), only when nothing
   * is running, so a drip that stopped is visible with its reason instead of disappearing.
   */
  lastEnrollment: {
    id: string;
    sequenceId: string;
    sequenceName: string;
    status: string;
    stopReason: string | null;
    stoppedAt: string | null;
    stepsSent: number;
    totalSteps: number;
    summary: string;
  } | null;
  nextMessage: {
    outboundId: string;
    kind: string;
    body: string;
    dueAt: string;
    status: string;
  } | null;
  pendingScheduled: number;
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

/** Run a query per chunk of ids (SQLite caps bound variables) and concatenate the rows. */
async function inChunks(ids: string[], run: (chunk: string[], marks: string) => Promise<unknown[]>, size = 400): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size);
    out.push(...(await run(chunk, chunk.map(() => "?").join(", "))));
  }
  return out;
}

export async function listStagesWithCounts(db: Db): Promise<StageWithCount[]> {
  return await db
    .prepare(`
      SELECT s.id, s.name, s.position,
        (SELECT COUNT(*) FROM lead l WHERE l.stage_id = s.id AND l.archived_at IS NULL) AS count
      FROM stage s
      ORDER BY s.position ASC
    `)
    .all() as StageWithCount[];
}

export async function listSequencesBrief(db: Db) {
  const rows = await db
    .prepare(`
      SELECT q.id, q.name, q.enabled,
        (SELECT COUNT(*) FROM sequence_step st WHERE st.sequence_id = q.id) AS step_count
      FROM sequence q
      ORDER BY q.name COLLATE NOCASE ASC
    `)
    .all() as { id: string; name: string; enabled: number; step_count: number }[];
  return rows.map((r) => ({ id: r.id, name: r.name, enabled: Boolean(r.enabled), stepCount: r.step_count }));
}

/** Load lead rows joined with their stage and primary phone, then attach sequence/queue info. */
async function buildCards(db: Db, rows: any[]): Promise<LeadCard[]> {
  if (rows.length === 0) return [];
  const ids = new Set(rows.map((r) => r.id as string));
  const idList = [...ids];

  // Only this page's leads (was: every active enrollment / pending row of the account).
  const enrollments = new Map<string, LeadCard["enrollment"]>();
  const enrRows = await inChunks(idList, (chunk, marks) =>
    db
      .prepare(`
        SELECT e.id, e.lead_id, e.sequence_id, q.name AS sequence_name, st.position AS step_position,
          (SELECT COUNT(*) FROM sequence_step x WHERE x.sequence_id = e.sequence_id) AS total_steps
        FROM sequence_enrollment e
        JOIN sequence q ON q.id = e.sequence_id
        LEFT JOIN sequence_step st ON st.id = e.current_step_id
        WHERE e.status = 'active' AND e.lead_id IN (${marks})
      `)
      .all(...chunk)
  );
  for (const e of enrRows) {
    if (!ids.has(e.lead_id)) continue;
    enrollments.set(e.lead_id, {
      id: e.id,
      sequenceId: e.sequence_id,
      sequenceName: e.sequence_name,
      stepNumber: e.step_position == null ? null : e.step_position + 1,
      totalSteps: e.total_steps,
    });
  }

  const lastEnrollments = new Map<string, NonNullable<LeadCard["lastEnrollment"]>>();
  const endedLeadIds = idList.filter((id) => !enrollments.has(id));
  const endedRows = await inChunks(endedLeadIds, (chunk, marks) =>
    db
      .prepare(`
        SELECT e.id, e.lead_id, e.sequence_id, q.name AS sequence_name, e.status, e.stop_reason, e.stopped_at,
          (SELECT COUNT(*) FROM sequence_step x WHERE x.sequence_id = e.sequence_id) AS total_steps,
          (SELECT COUNT(*) FROM outbound_queue o WHERE o.enrollment_id = e.id AND o.status = 'sent') AS steps_sent
        FROM sequence_enrollment e
        JOIN sequence q ON q.id = e.sequence_id
        WHERE e.status != 'active' AND e.lead_id IN (${marks})
          AND e.id = (
            SELECT e2.id FROM sequence_enrollment e2 WHERE e2.lead_id = e.lead_id
            ORDER BY e2.started_at DESC, e2.id DESC LIMIT 1
          )
      `)
      .all(...chunk)
  );
  for (const e of endedRows) {
    const stepsSent = Number(e.steps_sent ?? 0);
    const totalSteps = Number(e.total_steps ?? 0);
    lastEnrollments.set(e.lead_id, {
      id: e.id,
      sequenceId: e.sequence_id,
      sequenceName: e.sequence_name,
      status: e.status,
      stopReason: e.stop_reason ?? null,
      stoppedAt: iso(e.stopped_at),
      stepsSent,
      totalSteps,
      summary: enrollmentSummaryText({ status: e.status, stopReason: e.stop_reason ?? null, stepsSent, totalSteps }),
    });
  }

  const nextByLead = new Map<string, LeadCard["nextMessage"]>();
  const scheduledByLead = new Map<string, number>();
  const pending = (await inChunks(idList, (chunk, marks) =>
    db
      .prepare(`
        SELECT id, lead_id, kind, body, due_at, status FROM outbound_queue
        WHERE status IN ('queued', 'needs_approval', 'claimed') AND lead_id IN (${marks})
      `)
      .all(...chunk)
  )).sort((a: any, b: any) => a.due_at - b.due_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const o of pending) {
    if (!ids.has(o.lead_id)) continue;
    if (!nextByLead.has(o.lead_id)) {
      nextByLead.set(o.lead_id, {
        outboundId: o.id,
        kind: o.kind,
        body: String(o.body).slice(0, 160),
        dueAt: new Date(o.due_at).toISOString(),
        status: o.status,
      });
    }
    if (o.kind === "scheduled" && o.status === "queued") {
      scheduledByLead.set(o.lead_id, (scheduledByLead.get(o.lead_id) ?? 0) + 1);
    }
  }

  const tagMap = await tagsFor(db, idList);

  return rows.map((r) => ({
    id: r.id,
    displayName: r.display_name,
    email: r.email ?? null,
    company: r.company ?? null,
    notes: r.notes ?? "",
    stageId: r.stage_id,
    stageName: r.stage_name ?? "",
    aiEnabled: Boolean(r.ai_enabled),
    requireApproval: Boolean(r.require_approval),
    automationPaused: Boolean(r.automation_paused),
    doNotMessage: Boolean(r.do_not_message),
    doNotMessageReason: r.do_not_message_reason ?? null,
    waContactName: r.wa_contact_name ?? null,
    hiddenNumber: !r.primary_e164,
    source: r.source ?? null,
    campaign: r.campaign ?? null,
    tags: tagMap.get(r.id) ?? [],
    possibleDuplicateOf: r.possible_duplicate_of ?? null,
    followUpAt: iso(r.follow_up_at),
    followUpNote: r.follow_up_note ?? null,
    archivedAt: iso(r.archived_at),
    primaryPhone: r.primary_e164 ?? null,
    waJid: r.primary_wa_jid ?? null,
    waLid: r.primary_wa_lid ?? null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    stageChangedAt: new Date(r.stage_changed_at ?? r.created_at).toISOString(),
    lastInboundAt: iso(r.last_inbound_at),
    lastOutboundAt: iso(r.last_outbound_at),
    enrollment: enrollments.get(r.id) ?? null,
    lastEnrollment: enrollments.has(r.id) ? null : lastEnrollments.get(r.id) ?? null,
    nextMessage: nextByLead.get(r.id) ?? null,
    pendingScheduled: scheduledByLead.get(r.id) ?? 0,
  }));
}

const LEAD_SELECT = `
  SELECT l.*, s.name AS stage_name,
    p.e164 AS primary_e164, p.wa_jid AS primary_wa_jid, p.wa_lid AS primary_wa_lid
  FROM lead l
  JOIN stage s ON s.id = l.stage_id
  LEFT JOIN phone_identity p ON p.lead_id = l.id AND p.is_primary = 1
`;

export async function getLeadCard(db: Db, leadId: string): Promise<LeadCard | null> {
  const row = await db.prepare(`${LEAD_SELECT} WHERE l.id = ?`).get(leadId);
  return row ? (await buildCards(db, [row]))[0]! : null;
}

export type Tri = "yes" | "no";

/** Filters shared by the board, bulk actions ("select all matching") and counts. */
export interface BoardFilter {
  q?: string;
  stageId?: string;
  includeArchived?: boolean;
  ai?: Tri;
  auto?: Tri;
  inSequence?: Tri;
  doNotMessage?: Tri;
  /** Exact source; "__none__" = leads without a source. */
  source?: string;
  campaign?: string;
  tag?: string;
  /** Follow-up reminder: due (overdue + rest of today), overdue, today, upcoming, set, none. */
  followUp?: FollowUpScope;
  /** "Now" and end of today in the desk timezone; filled by withFollowUpClock. */
  followUpClock?: FollowUpClock;
}

/** Resolve the desk-timezone clock once per request when a follow-up filter is used. */
export async function withFollowUpClock<T extends BoardFilter>(db: Db, f: T): Promise<T> {
  if (!f.followUp || f.followUpClock) return f;
  return { ...f, followUpClock: await followUpClock(db) };
}

export interface BoardQuery extends BoardFilter {
  /** Page size. With stageId: that stage's page (default 100, max 500). Without: per stage (default 50, max 200). */
  limit?: number;
  /** Opaque cursor from a previous page (only with stageId). */
  cursor?: string;
}

const triOf = (v: unknown): Tri | undefined => (v === "yes" || v === "true" ? "yes" : v === "no" || v === "false" ? "no" : undefined);

/** Parse filter query params / JSON (strings "yes"/"no"/"true"/"false" or booleans). */
export function parseBoardFilter(raw: Record<string, unknown> | null | undefined): BoardFilter {
  const r = raw ?? {};
  const tri = (k: string) => (typeof r[k] === "boolean" ? (r[k] ? "yes" : "no") : triOf(r[k]));
  return {
    q: typeof r["q"] === "string" ? r["q"] : undefined,
    stageId: typeof r["stageId"] === "string" && r["stageId"] ? r["stageId"] : undefined,
    includeArchived: r["includeArchived"] === true || r["includeArchived"] === "true",
    ai: tri("ai"),
    auto: tri("auto"),
    inSequence: tri("inSequence"),
    doNotMessage: tri("doNotMessage"),
    source: typeof r["source"] === "string" && r["source"] ? r["source"] : undefined,
    campaign: typeof r["campaign"] === "string" && r["campaign"] ? r["campaign"] : undefined,
    tag: typeof r["tag"] === "string" && r["tag"] ? r["tag"].trim().toLowerCase() : undefined,
    followUp: parseFollowUpScope(r["followUp"]),
  };
}

/**
 * Digits to look for in stored E.164 numbers when someone searches a phone number (S1).
 * People type numbers the way they see them: "098290 12345" (Indian trunk 0), "0091 98290 12345"
 * (international 00), "+91-98290-12345". Stored numbers are "+919829012345", so leading zeros
 * are dropped (a bare "0" or "00" keeps its digits). Returns null when the search has no digits.
 */
export function phoneSearchDigits(q: string): string | null {
  const digits = q.replace(/\D/g, "");
  if (!digits) return null;
  const stripped = digits.replace(/^0+/, "");
  return stripped || digits;
}

/**
 * Phone part of a search: matches any number on the lead, not just the primary one, so a
 * customer's second WhatsApp number kept by a merge (N3) or added later is findable too.
 */
export function phoneSearchCondition(q: string): { sql: string; params: string[] } | null {
  const digits = phoneSearchDigits(q);
  if (!digits) return null;
  return {
    sql: "EXISTS (SELECT 1 FROM phone_identity px WHERE px.lead_id = l.id AND px.e164 LIKE ?)",
    params: [`%${digits}%`],
  };
}

/** WHERE parts for a filter (expects `lead l` joined with primary phone `p`). */
export function filterConditions(f: BoardFilter, opts: { withStage: boolean } = { withStage: true }) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (!f.includeArchived) where.push("l.archived_at IS NULL");
  if (opts.withStage && f.stageId) {
    where.push("l.stage_id = ?");
    params.push(f.stageId);
  }
  const q = f.q?.trim();
  if (q) {
    const term = `%${q}%`;
    const phone = phoneSearchCondition(q);
    where.push(`(l.display_name LIKE ? OR l.email LIKE ? OR l.company LIKE ? OR l.notes LIKE ?${phone ? ` OR ${phone.sql}` : ""})`);
    params.push(term, term, term, term);
    if (phone) params.push(...phone.params);
  }
  if (f.ai) where.push(`l.ai_enabled = ${f.ai === "yes" ? 1 : 0}`);
  if (f.auto) where.push(`l.automation_paused = ${f.auto === "yes" ? 0 : 1}`);
  if (f.doNotMessage) where.push(`l.do_not_message = ${f.doNotMessage === "yes" ? 1 : 0}`);
  if (f.source === "__none__") where.push("l.source IS NULL");
  else if (f.source) {
    where.push("l.source = ? COLLATE NOCASE");
    params.push(f.source);
  }
  if (f.campaign) {
    where.push("l.campaign = ? COLLATE NOCASE");
    params.push(f.campaign);
  }
  if (f.tag) {
    where.push("EXISTS (SELECT 1 FROM lead_tag t WHERE t.lead_id = l.id AND t.tag = ?)");
    params.push(f.tag);
  }
  if (f.followUp) {
    const c = followUpCondition(f.followUp, f.followUpClock ?? clockFor(Date.now(), "UTC"));
    where.push(c.sql);
    params.push(...c.params);
  }
  if (f.inSequence) {
    where.push(
      `${f.inSequence === "yes" ? "" : "NOT "}EXISTS (SELECT 1 FROM sequence_enrollment e WHERE e.lead_id = l.id AND e.status = 'active')`
    );
  }
  return { where, params };
}

const LEAD_FROM = `FROM lead l LEFT JOIN phone_identity p ON p.lead_id = l.id AND p.is_primary = 1`;

function encodeCursor(row: { created_at: number; id: string }): string {
  return Buffer.from(`${row.created_at}:${row.id}`).toString("base64url");
}
function decodeCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (!cursor) return null;
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split(":");
    const createdAt = Number(ts);
    if (!Number.isFinite(createdAt) || !id) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/** Ids of every lead matching a filter, newest first (bulk "select all matching"). */
export async function idsMatching(db: Db, filter: BoardFilter, max: number): Promise<string[]> {
  const f = await withFollowUpClock(db, filter);
  const { where, params } = filterConditions(f);
  const rows = await db
    .prepare(`SELECT l.id ${LEAD_FROM} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY l.created_at DESC, l.id DESC LIMIT ?`)
    .all(...params, max + 1) as { id: string }[];
  return rows.map((r) => r.id);
}

/** Per-stage count of leads matching the filter (ignores the filter's stageId). */
export async function matchingCounts(db: Db, filter: BoardFilter): Promise<Map<string, number>> {
  const f = await withFollowUpClock(db, filter);
  const { where, params } = filterConditions(f, { withStage: false });
  const rows = await db
    .prepare(`SELECT l.stage_id AS stage_id, COUNT(*) AS n ${LEAD_FROM} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY l.stage_id`)
    .all(...params) as { stage_id: string; n: number }[];
  return new Map(rows.map((r) => [r.stage_id, Number(r.n)]));
}

async function stagePage(db: Db, f: BoardFilter, stageId: string, limit: number, cursor: string | undefined) {
  const { where, params } = filterConditions({ ...f, stageId });
  const c = decodeCursor(cursor);
  if (c) {
    where.push("(l.created_at < ? OR (l.created_at = ? AND l.id < ?))");
    params.push(c.createdAt, c.createdAt, c.id);
  }
  const rows = await db
    .prepare(`${LEAD_SELECT} WHERE ${where.join(" AND ")} ORDER BY l.created_at DESC, l.id DESC LIMIT ?`)
    .all(...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: page, nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null };
}

/**
 * Everything the stage board needs: stage totals, per-stage matching counts (same filters as
 * the cards, computed in SQL) and cards paged per stage, so no stage is starved by newer
 * leads in other stages. Before, the board loaded the newest 500 leads of the whole account
 * and filtered/counted them in the browser.
 */
export async function getBoard(db: Db, rawQuery: BoardQuery) {
  const query = await withFollowUpClock(db, rawQuery);
  const stages = await listStagesWithCounts(db);
  const matching = await matchingCounts(db, query);
  const nextCursors: Record<string, string | null> = {};
  const rows: any[] = [];

  if (query.stageId) {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const page = await stagePage(db, query, query.stageId, limit, query.cursor);
    rows.push(...page.rows);
    nextCursors[query.stageId] = page.nextCursor;
  } else {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    for (const s of stages) {
      if (!matching.get(s.id)) {
        nextCursors[s.id] = null;
        continue;
      }
      const page = await stagePage(db, query, s.id, limit, undefined);
      rows.push(...page.rows);
      nextCursors[s.id] = page.nextCursor;
    }
  }

  const truncated = Object.values(nextCursors).some((c) => c !== null);
  return {
    stages: stages.map((s) => ({ ...s, matching: matching.get(s.id) ?? 0 })),
    items: await buildCards(db, rows),
    nextCursors,
    nextCursor: query.stageId ? nextCursors[query.stageId] ?? null : null,
    truncated,
  };
}

/**
 * Today's call list: live leads with a follow-up in `scope`, soonest first (overdue on top),
 * keyset-paged on (follow_up_at, id), plus overdue / today / upcoming counts.
 */
export async function listFollowUps(
  db: Db,
  opts: { scope?: FollowUpScope; limit?: number; cursor?: string; clock?: FollowUpClock } = {}
) {
  const clock = opts.clock ?? await followUpClock(db);
  const scope: FollowUpScope = opts.scope && opts.scope !== "none" ? opts.scope : "due";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const cond = followUpCondition(scope, clock);
  const where = ["l.archived_at IS NULL", cond.sql];
  const params: (string | number)[] = [...cond.params];
  const c = decodeFollowUpCursor(opts.cursor);
  if (c) {
    where.push("(l.follow_up_at > ? OR (l.follow_up_at = ? AND l.id > ?))");
    params.push(c.at, c.at, c.id);
  }
  const rows = await db
    .prepare(`${LEAD_SELECT} WHERE ${where.join(" AND ")} ORDER BY l.follow_up_at ASC, l.id ASC LIMIT ?`)
    .all(...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    scope,
    timezone: clock.timezone,
    now: new Date(clock.now).toISOString(),
    dayEnd: new Date(clock.dayEnd).toISOString(),
    counts: await followUpCounts(db, clock),
    items: await buildCards(db, page),
    nextCursor: hasMore ? encodeFollowUpCursor(page[page.length - 1]) : null,
  };
}

const optionalText = (value: unknown, field: string, max: number): Result<string | null> => {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return fail(400, "validation", `${field} must be a string or null.`);
  const trimmed = value.trim();
  if (trimmed.length > max) return fail(400, "validation", `${field} must be at most ${max} characters.`);
  return { ok: true, value: trimmed || null };
};

export interface SourceFields {
  source?: string | null;
  campaign?: string | null;
  tags?: string[];
  addTags?: string[];
  removeTags?: string[];
}

/** Validate source (must be a Source option; null clears), campaign, tags / addTags / removeTags. */
export async function checkSourceFields(db: Db, b: Record<string, unknown>): Promise<Result<SourceFields>> {
  const out: SourceFields = {};
  if (b["source"] !== undefined) {
    if (b["source"] === null || b["source"] === "") out.source = null;
    else if (typeof b["source"] !== "string") return fail(400, "validation", "source must be a string or null.");
    else {
      const name = await canonicalSource(db, b["source"]);
      if (!name) return fail(400, "validation", `Unknown source "${b["source"]}". Add it under Settings → Lead sources first.`);
      out.source = name;
    }
  }
  if (b["campaign"] !== undefined) {
    if (b["campaign"] === null || b["campaign"] === "") out.campaign = null;
    else if (typeof b["campaign"] !== "string" || b["campaign"].trim().length > 120) {
      return fail(400, "validation", "campaign must be a string of at most 120 characters.");
    } else out.campaign = b["campaign"].replace(/\s+/g, " ").trim();
  }
  for (const key of ["tags", "addTags", "removeTags"] as const) {
    if (b[key] === undefined) continue;
    const tags = normalizeTags(b[key]);
    if (!tags) return fail(400, "validation", `${key} must be an array of at most 20 tags, each up to 40 characters.`);
    out[key] = tags;
  }
  return { ok: true, value: out };
}

/** Validate optional email/company inputs (shared with POST /leads). */
export function checkContactFields(email: unknown, company: unknown): Result<null> {
  if (email !== undefined) {
    const r = optionalText(email, "email", 200);
    if (!r.ok) return r;
    if (r.value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.value)) return fail(400, "validation", "email is not a valid address.");
  }
  if (company !== undefined) {
    const r = optionalText(company, "company", 200);
    if (!r.ok) return r;
  }
  return { ok: true, value: null };
}

/**
 * Apply a partial update to a lead. Used by PATCH /leads/:id and the WhatsApp panel.
 * Moving stage stamps stage_changed_at; turning on do-not-message cancels pending sends.
 */
/** Who changed the lead, for automation rules (stage_entered). */
export interface UpdateLeadOptions {
  /** false = change the stage without running automation rules (bulk "Move only"). */
  runAutomations?: boolean;
  origin?: Origin;
  depth?: number;
  causedByRuleId?: string | null;
}

export async function updateLead(db: Db, leadId: string, body: unknown, opts: UpdateLeadOptions = {}): Promise<Result<null>> {
  const lead = await db.prepare("SELECT * FROM lead WHERE id = ?").get(leadId) as any;
  if (!lead) return fail(404, "not_found", "Lead not found.");
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;

  if (b["displayName"] !== undefined && (typeof b["displayName"] !== "string" || !b["displayName"].trim())) {
    return fail(400, "validation", "displayName must be a non-empty string.");
  }
  if (b["notes"] !== undefined && (typeof b["notes"] !== "string" || b["notes"].length > 10000)) {
    return fail(400, "validation", "notes must be a string of at most 10,000 characters.");
  }
  const notesCc = parseNotesConcurrency(b);
  if (!notesCc.ok) return fail(400, "validation", notesCc.message);
  for (const flag of ["aiEnabled", "requireApproval", "automationPaused", "doNotMessage"]) {
    if (b[flag] !== undefined && typeof b[flag] !== "boolean") {
      return fail(400, "validation", `${flag} must be true or false.`);
    }
  }
  let email = lead.email as string | null;
  if (b["email"] !== undefined) {
    const r = optionalText(b["email"], "email", 200);
    if (!r.ok) return r;
    if (r.value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.value)) {
      return fail(400, "validation", "email is not a valid address.");
    }
    email = r.value;
  }
  let company = lead.company as string | null;
  if (b["company"] !== undefined) {
    const r = optionalText(b["company"], "company", 200);
    if (!r.ok) return r;
    company = r.value;
  }
  if (b["stageId"] !== undefined) {
    if (typeof b["stageId"] !== "string" || !await db.prepare("SELECT id FROM stage WHERE id = ?").get(b["stageId"])) {
      return fail(400, "validation", "Invalid stageId.");
    }
  }
  const sourceFields = await checkSourceFields(db, b);
  if (!sourceFields.ok) return sourceFields;
  const sf = sourceFields.value;

  const now = Date.now();
  const fuAt = parseFollowUpAt(b["followUpAt"], now);
  if (!fuAt.ok) return fail(400, "validation", fuAt.message);
  const fuNote = parseFollowUpNote(b["followUpNote"]);
  if (!fuNote.ok) return fail(400, "validation", fuNote.message);
  if (fuNote.value && fuAt.value === undefined && lead.follow_up_at == null) {
    return fail(400, "validation", "Set followUpAt together with followUpNote.");
  }
  // Clearing the time (done / cancelled) clears its note too, unless a new note is given with a new time.
  const followUpAt = fuAt.value !== undefined ? fuAt.value : lead.follow_up_at ?? null;
  // Rescheduling without a note keeps the old note.
  const followUpNote = followUpAt === null ? null : fuNote.value !== undefined ? fuNote.value : lead.follow_up_note ?? null;
  const flag = (key: string, current: number) => (b[key] !== undefined ? (b[key] ? 1 : 0) : current);
  const stageId = (b["stageId"] as string | undefined) ?? lead.stage_id;
  const stageChangedAt = stageId !== lead.stage_id ? now : lead.stage_changed_at ?? lead.created_at;

  // Notes: merged against the row as it is inside the write lock, so two saves can't both win.
  let notesValue: string = lead.notes;
  try {
  await db.transaction(async () => {
    if (typeof b["notes"] === "string") {
      if (notesCc.base === null) {
        notesValue = b["notes"];
      } else {
        const fresh = await db.prepare("SELECT notes FROM lead WHERE id = ?").get(leadId) as { notes: string | null } | undefined;
        const m = mergeNotes(notesCc.base, b["notes"], fresh?.notes ?? "", notesCc.keepBoth);
        if (m.kind !== "ok") throw new NotesConflictError(m.current, m.kind === "too_long");
        notesValue = m.notes;
      }
    }
    await db.prepare(`
      UPDATE lead
      SET display_name = ?, notes = ?, stage_id = ?, ai_enabled = ?, require_approval = ?,
          automation_paused = ?, do_not_message = ?, email = ?, company = ?, stage_changed_at = ?, updated_at = ?,
          name_is_placeholder = ?, do_not_message_reason = ?, do_not_message_at = ?,
          source = ?, campaign = ?, follow_up_at = ?, follow_up_note = ?
      WHERE id = ?
    `).run(
      typeof b["displayName"] === "string" ? b["displayName"].trim() : lead.display_name,
      notesValue,
      stageId,
      flag("aiEnabled", lead.ai_enabled),
      flag("requireApproval", lead.require_approval),
      flag("automationPaused", lead.automation_paused),
      flag("doNotMessage", lead.do_not_message),
      email,
      company,
      stageChangedAt,
      now,
      typeof b["displayName"] === "string" ? 0 : lead.name_is_placeholder ?? 0,
      b["doNotMessage"] === false
        ? null
        : b["doNotMessage"] === true && !lead.do_not_message
          ? "operator"
          : lead.do_not_message_reason ?? null,
      b["doNotMessage"] === false
        ? null
        : b["doNotMessage"] === true && !lead.do_not_message
          ? now
          : lead.do_not_message_at ?? null,
      sf.source !== undefined ? sf.source : lead.source ?? null,
      sf.campaign !== undefined ? sf.campaign : lead.campaign ?? null,
      followUpAt,
      followUpNote,
      leadId
    );
    if (stageId !== lead.stage_id && opts.runAutomations !== false) {
      await emitAutomationEvent(db, {
        type: "stage_entered",
        leadId,
        stageId,
        origin: opts.origin ?? "manual",
        depth: opts.depth ?? 0,
        causedByRuleId: opts.causedByRuleId ?? null,
      }, now);
    }
    if (sf.tags) await setLeadTags(db, leadId, sf.tags);
    if (sf.addTags) await addLeadTags(db, leadId, sf.addTags);
    if (sf.removeTags) await removeLeadTags(db, leadId, sf.removeTags);

    // doNotMessage = true cancels queued and needs_approval outbound rows and active sequence enrollments
    if (b["doNotMessage"] === true) {
      await db.prepare(`
        UPDATE outbound_queue SET status = 'cancelled', last_error = 'do_not_message'
        WHERE lead_id = ? AND status IN ('queued', 'needs_approval')
      `).run(leadId);
      await db.prepare(`
        UPDATE sequence_enrollment
        SET status = 'stopped', stop_reason = 'do_not_message', stopped_at = ?
        WHERE lead_id = ? AND status = 'active'
      `).run(now, leadId);
    }
  });
  } catch (err) {
    if (err instanceof NotesConflictError) {
      return err.tooLong
        ? { ok: false, status: 409, code: "notes_too_long", message: "Someone else changed these notes meanwhile and both versions together are longer than 10,000 characters. Shorten the notes and save again.", details: { currentNotes: err.current } }
        : { ok: false, status: 409, code: "notes_conflict", message: "Someone else changed these notes after you opened them. Nothing was overwritten: choose what to keep.", details: { currentNotes: err.current } };
    }
    throw err;
  }

  return { ok: true, value: null };
}

/** The desk's source for leads created from WhatsApp (null when unset or no longer an option). */
export async function defaultInboundSource(db: Db): Promise<string | null> {
  const row = await db.prepare("SELECT default_inbound_source AS s FROM desk_policy WHERE id = 1").get() as { s: string | null } | undefined;
  return row?.s ? await canonicalSource(db, row.s) : null;
}

/** Display name for a lead that nobody named: the phone, or a hidden-number label. */
export function placeholderName(phoneUser: string | null, lid: string | null, jid: string | null): string {
  if (phoneUser) return `+${phoneUser}`;
  const id = (lid || jid || "").replace(/@.*$/, "");
  return id ? `WhatsApp contact (hidden number …${id.slice(-4)})` : "WhatsApp contact";
}

export interface ContactRef {
  chatJid?: string | null;
  lid?: string | null;
  phoneUser?: string | null;
}

function normalizeContact(ref: ContactRef) {
  const chatJid = typeof ref.chatJid === "string" ? ref.chatJid : null;
  const lid = typeof ref.lid === "string" && ref.lid.endsWith("@lid") ? ref.lid : chatJid?.endsWith("@lid") ? chatJid : null;
  const jid = chatJid && (chatJid.endsWith("@c.us") || chatJid.endsWith("@s.whatsapp.net")) ? chatJid : null;
  let digits = typeof ref.phoneUser === "string" ? ref.phoneUser.replace(/\D/g, "") : "";
  if (!digits && jid) digits = jid.replace(/@.*$/, "").replace(/\D/g, "");
  return { lid, jid, digits: /^\d{5,20}$/.test(digits) ? digits : null };
}

/** Match a WhatsApp contact to a lead: by lid, then jid, then E.164 (same order as inbound). */
export async function findLeadIdByContact(db: Db, ref: ContactRef): Promise<string | null> {
  const { lid, jid, digits } = normalizeContact(ref);
  const hit =
    (lid && (await db.prepare("SELECT lead_id FROM phone_identity WHERE wa_lid = ?").get(lid) as any)) ||
    (jid && (await db.prepare("SELECT lead_id FROM phone_identity WHERE wa_jid = ?").get(jid) as any)) ||
    (digits && (await db.prepare("SELECT lead_id FROM phone_identity WHERE e164 = ?").get(`+${digits}`) as any)) ||
    null;
  return hit?.lead_id ?? null;
}

/** Create a lead for a WhatsApp chat (from the side panel's "Create lead"). */
export async function createLeadFromContact(
  db: Db,
  input: ContactRef & {
    displayName?: unknown;
    stageId?: unknown;
    notes?: unknown;
    email?: unknown;
    company?: unknown;
    source?: unknown;
    campaign?: unknown;
    tags?: unknown;
  }
): Promise<Result<string>> {
  const { lid, jid, digits } = normalizeContact(input);
  if (!lid && !jid && !digits) {
    return fail(400, "validation", "This chat has no phone number or WhatsApp id to save.");
  }
  if (typeof input.chatJid === "string" && !/@(c\.us|s\.whatsapp\.net|lid)$/.test(input.chatJid)) {
    return fail(400, "validation", "Only one-to-one chats can be saved as leads.");
  }
  const existing = await findLeadIdByContact(db, input);
  if (existing) return fail(409, "conflict", "This contact is already a lead.");

  let e164: string | null = null;
  if (digits) {
    try {
      e164 = parseAndNormalizePhone(`+${digits}`, null).e164;
    } catch {
      e164 = null; // keep the WhatsApp ids; the number may be a non-dialable lid user part
    }
  }
  const namedByOperator = typeof input.displayName === "string" && input.displayName.trim().length > 0;
  const displayName = namedByOperator
    ? (input.displayName as string).trim().slice(0, 200)
    : e164 ?? placeholderName(null, lid, jid);

  let stageId = typeof input.stageId === "string" ? input.stageId : null;
  if (stageId && !await db.prepare("SELECT id FROM stage WHERE id = ?").get(stageId)) {
    return fail(400, "validation", "Invalid stageId.");
  }
  if (!stageId) {
    const first = await db.prepare("SELECT id FROM stage ORDER BY position ASC LIMIT 1").get() as { id: string } | undefined;
    if (!first) return fail(400, "validation", "No stage available.");
    stageId = first.id;
  }
  const notes = typeof input.notes === "string" ? input.notes.slice(0, 10000) : "";
  const email = input.email === undefined ? { ok: true as const, value: null } : optionalText(input.email, "email", 200);
  if (!email.ok) return email;
  const company =
    input.company === undefined ? { ok: true as const, value: null } : optionalText(input.company, "company", 200);
  if (!company.ok) return company;

  const src = await checkSourceFields(db, {
    source: input.source,
    campaign: input.campaign,
    tags: input.tags,
  } as Record<string, unknown>);
  if (!src.ok) return src;
  const source = src.value.source !== undefined ? src.value.source : await defaultInboundSource(db);

  const leadId = generateUlid("led");
  const now = Date.now();
  await db.transaction(async () => {
    await db.prepare(`
      INSERT INTO lead (id, display_name, notes, stage_id, ai_enabled, require_approval, automation_paused,
        do_not_message, archived_at, created_at, updated_at, email, company, stage_changed_at, name_is_placeholder,
        source, campaign, created_via)
      VALUES (?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'extension')
    `).run(leadId, displayName, notes, stageId, now, now, email.value, company.value, now, namedByOperator ? 0 : 1,
      source, src.value.campaign ?? null);
    if (src.value.tags?.length) await setLeadTags(db, leadId, src.value.tags);
    await db.prepare(`
      INSERT INTO phone_identity (id, lead_id, e164, wa_jid, wa_lid, is_primary, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `).run(generateUlid("phn"), leadId, e164, jid, lid, now);
    await emitAutomationEvent(db, { type: "lead_created", leadId, origin: "extension" }, now);
  });
  scheduleDrain(db);
  return { ok: true, value: leadId };
}

/** Cancel the lead's active enrollment and its pending step. */
export async function cancelActiveEnrollment(db: Db, leadId: string): Promise<Result<null>> {
  const enr = await db
    .prepare("SELECT id FROM sequence_enrollment WHERE lead_id = ? AND status = 'active'")
    .get(leadId) as { id: string } | undefined;
  if (!enr) return fail(409, "conflict", "Lead has no active sequence.");
  const now = Date.now();
  await db.transaction(async () => {
    await db.prepare(`
      UPDATE sequence_enrollment SET status = 'cancelled', stopped_at = ?, stop_reason = 'cancelled'
      WHERE id = ? AND status = 'active'
    `).run(now, enr.id);
    await db.prepare(`
      UPDATE outbound_queue SET status = 'cancelled'
      WHERE enrollment_id = ? AND status IN ('queued', 'needs_approval')
    `).run(enr.id);
  });
  return { ok: true, value: null };
}
