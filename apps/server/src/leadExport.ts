/**
 * CSV export of leads (2026-12-07 complaint, interior-design studio): the owner could import
 * 10,000 leads but never get them out again — no way to hand a filtered list to a telecaller,
 * send it to the accountant, upload it as a Meta custom audience, or keep an offline copy.
 *
 * GET /leads/export?<board filters>  -> text/csv (UTF-8 with BOM so Excel shows Hindi names)
 *
 * Same filters as the board / bulk "select all matching" (`filterConditions`), so the file is
 * exactly what the owner is looking at. Merged-away duplicates are never exported. Columns use
 * the import header names (name, phone, email, company, stage, source, campaign, tags, notes)
 * so the file can be imported back. Read in keyset pages so a 10k export does not run one
 * giant query on Turso.
 */
import type { Db } from "./db.js";
import { filterConditions, withFollowUpClock, type BoardFilter } from "./crm.js";
import { deskTimezone } from "./followUp.js";
import { tagsFor } from "./leadSource.js";
import { looksLikePlaceholderName } from "./template.js";

export const EXPORT_MAX_ROWS = 50_000;
const PAGE = 1000;

export const EXPORT_COLUMNS = [
  "name",
  "phone",
  "email",
  "company",
  "stage",
  "source",
  "campaign",
  "tags",
  "notes",
  "follow_up_at",
  "follow_up_note",
  "do_not_message",
  "do_not_message_reason",
  "sequence",
  "last_inbound_at",
  "last_outbound_at",
  "created_at",
  "archived",
] as const;

/**
 * One CSV cell (RFC 4180). Text starting with = + - @ (or tab / CR) is prefixed with ' so a
 * spreadsheet does not run it as a formula (CSV injection from a customer-typed name or note).
 * Plain phone numbers like +919876543210 are left alone.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^\+?\d{6,15}$/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function csvLine(cells: (string | number | null | undefined)[]): string {
  return cells.map(csvCell).join(",");
}

/** "2026-12-07 14:05" in the desk timezone (spreadsheet-friendly, no seconds). */
export function deskDateTime(ms: number | null | undefined, timezone: string): string {
  if (!ms) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

interface ExportRow {
  id: string;
  created_at: number;
  display_name: string;
  name_is_placeholder?: number | null;
  e164: string | null;
  email: string | null;
  company: string | null;
  stage_name: string | null;
  source: string | null;
  campaign: string | null;
  notes: string | null;
  follow_up_at: number | null;
  follow_up_note: string | null;
  do_not_message: number;
  do_not_message_reason: string | null;
  sequence_name: string | null;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  archived_at: number | null;
}

export interface LeadExport {
  csv: string;
  rows: number;
  /** Leads with no phone number (WhatsApp hidden-number contacts): exported with an empty phone. */
  withoutPhone: number;
  /** More leads matched than EXPORT_MAX_ROWS; the file holds the newest EXPORT_MAX_ROWS. */
  truncated: boolean;
  timezone: string;
}

export async function exportLeadsCsv(db: Db, filter: BoardFilter, max = EXPORT_MAX_ROWS): Promise<LeadExport> {
  const f = await withFollowUpClock(db, filter);
  const timezone = await deskTimezone(db);
  const base = filterConditions(f);
  base.where.push("l.merged_into IS NULL");

  const lines: string[] = [csvLine([...EXPORT_COLUMNS])];
  let rows = 0;
  let withoutPhone = 0;
  let truncated = false;
  let cursor: { createdAt: number; id: string } | null = null;

  while (rows < max) {
    const where = [...base.where];
    const params: (string | number)[] = [...base.params];
    if (cursor) {
      where.push("(l.created_at < ? OR (l.created_at = ? AND l.id < ?))");
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    const take = Math.min(PAGE, max - rows);
    const page = (await db
      .prepare(
        `SELECT l.id, l.created_at, l.display_name, l.name_is_placeholder, p.e164, l.email, l.company, s.name AS stage_name,
                l.source, l.campaign, l.notes, l.follow_up_at, l.follow_up_note, l.do_not_message,
                l.do_not_message_reason, l.last_inbound_at, l.last_outbound_at, l.archived_at,
                (SELECT sq.name FROM sequence_enrollment e JOIN sequence sq ON sq.id = e.sequence_id
                  WHERE e.lead_id = l.id AND e.status = 'active' ORDER BY e.started_at DESC LIMIT 1) AS sequence_name
           FROM lead l
           LEFT JOIN phone_identity p ON p.lead_id = l.id AND p.is_primary = 1
           LEFT JOIN stage s ON s.id = l.stage_id
          WHERE ${where.join(" AND ")}
          ORDER BY l.created_at DESC, l.id DESC
          LIMIT ?`
      )
      .all(...params, take + 1)) as ExportRow[];
    const hasMore = page.length > take;
    const chunk = hasMore ? page.slice(0, take) : page;
    if (chunk.length === 0) break;
    const tags = await tagsFor(db, chunk.map((r) => r.id));
    for (const r of chunk) {
      if (!r.e164) withoutPhone++;
      lines.push(
        csvLine([
          r.name_is_placeholder || looksLikePlaceholderName(r.display_name) ? "" : r.display_name.replace(/^~\s*/, ""),
          r.e164 ?? "",
          r.email,
          r.company,
          r.stage_name,
          r.source,
          r.campaign,
          (tags.get(r.id) ?? []).join("; "),
          r.notes,
          deskDateTime(r.follow_up_at, timezone),
          r.follow_up_note,
          r.do_not_message ? "yes" : "no",
          r.do_not_message_reason,
          r.sequence_name,
          deskDateTime(r.last_inbound_at, timezone),
          deskDateTime(r.last_outbound_at, timezone),
          deskDateTime(r.created_at, timezone),
          r.archived_at ? "yes" : "no",
        ])
      );
    }
    rows += chunk.length;
    const last = chunk[chunk.length - 1]!;
    cursor = { createdAt: last.created_at, id: last.id };
    if (!hasMore) break;
    if (rows >= max) {
      truncated = true;
      break;
    }
  }

  return { csv: "\uFEFF" + lines.join("\r\n") + "\r\n", rows, withoutPhone, truncated, timezone };
}

/** leads-2026-12-07.csv (date in the desk timezone). */
export function exportFileName(nowMs: number, timezone: string): string {
  return `leads-${deskDateTime(nowMs, timezone).slice(0, 10)}.csv`;
}
