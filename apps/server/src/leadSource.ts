/** Lead source / campaign / tags (grok/bug-fixing Phase 4). */
import type { Db } from "./db.js";
import { generateUlid } from "@leaddesk/shared";

export const MAX_TAGS = 20;

/** Tags: trimmed, spaces collapsed, lower case, 1-40 chars, unique. Returns null when invalid. */
export function normalizeTags(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return null;
    const t = raw.replace(/\s+/g, " ").trim().toLowerCase();
    if (!t) continue;
    if (t.length > 40) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out.length > MAX_TAGS ? null : out;
}

/** "vip, jee 2027; follow up" -> ["vip", "jee 2027", "follow up"] */
export function splitTagText(text: string): string[] {
  return text.split(/[,;|]/).map((t) => t.trim()).filter(Boolean);
}

export async function listSourceOptions(db: Db): Promise<{ id: string; name: string; position: number }[]> {
  return await db.prepare("SELECT id, name, position FROM lead_source_option ORDER BY position ASC, name ASC").all() as any[];
}

/** Canonical option name for a source (case-insensitive), or null if it is not an option. */
export async function canonicalSource(db: Db, value: string): Promise<string | null> {
  const row = await db.prepare("SELECT name FROM lead_source_option WHERE name = ? COLLATE NOCASE").get(value.trim()) as { name: string } | undefined;
  return row?.name ?? null;
}

/** Add a source option if missing (used by import); returns the canonical name. */
export async function ensureSourceOption(db: Db, value: string): Promise<string> {
  const name = value.replace(/\s+/g, " ").trim().slice(0, 60);
  const existing = await canonicalSource(db, name);
  if (existing) return existing;
  const max = await db.prepare("SELECT COALESCE(MAX(position), -1) AS p FROM lead_source_option").get() as { p: number };
  await db.prepare("INSERT INTO lead_source_option (id, name, position, created_at) VALUES (?, ?, ?, ?)").run(generateUlid("src"), name, max.p + 1, Date.now());
  return name;
}

export async function setLeadTags(db: Db, leadId: string, tags: string[]): Promise<void> {
  await db.prepare("DELETE FROM lead_tag WHERE lead_id = ?").run(leadId);
  await addLeadTags(db, leadId, tags);
}

export async function addLeadTags(db: Db, leadId: string, tags: string[]): Promise<void> {
  const now = Date.now();
  for (const t of tags) {
    await db.prepare("INSERT OR IGNORE INTO lead_tag (lead_id, tag, created_at) VALUES (?, ?, ?)").run(leadId, t, now);
  }
}

export async function removeLeadTags(db: Db, leadId: string, tags: string[]): Promise<void> {
  for (const t of tags) await db.prepare("DELETE FROM lead_tag WHERE lead_id = ? AND tag = ?").run(leadId, t);
}

export async function tagsFor(db: Db, leadIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < leadIds.length; i += 400) {
    const chunk = leadIds.slice(i, i + 400);
    const rows = await db
      .prepare(`SELECT lead_id, tag FROM lead_tag WHERE lead_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY tag`)
      .all(...chunk) as { lead_id: string; tag: string }[];
    for (const r of rows) {
      const arr = out.get(r.lead_id) ?? [];
      arr.push(r.tag);
      out.set(r.lead_id, arr);
    }
  }
  return out;
}
