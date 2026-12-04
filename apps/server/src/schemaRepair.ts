/**
 * Schema drift repair (bug N11).
 *
 * `runMigrations` trusts `schema_migration`: a version listed there is never run again. If a
 * database has a version recorded whose SQL never ran here (live case: a Turso account database
 * with version 6 recorded but without the desk_policy columns 006 adds), every later read or
 * write of those columns fails with "no such column" and nothing ever heals it.
 *
 * So after migrating we compare the database with the schema the migration files produce
 * (built once per process in an in-memory SQLite) and add whatever is missing:
 *   - whole tables (their CREATE TABLE from the reference schema),
 *   - columns (the exact `ALTER TABLE … ADD COLUMN …` definition from the migration files,
 *     else a definition rebuilt from the reference column's type / NOT NULL / default),
 *   - indexes (their CREATE INDEX from the reference schema).
 * Columns that came with a data backfill also get that backfill. It is idempotent and only adds:
 * extra tables/columns in the live database are left alone. Each fix is logged once, so the
 * server log shows exactly what had drifted.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type { Db } from "./db.js";

interface RefColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}
interface RefSchema {
  /** table name -> CREATE TABLE sql, in creation order */
  tables: Map<string, string>;
  columns: Map<string, RefColumn[]>;
  /** index name -> { table, sql } (only explicit indexes) */
  indexes: Map<string, { table: string; sql: string }>;
  /** "table.column" -> column definition text from an ALTER TABLE … ADD COLUMN in a migration */
  addColumnDefs: Map<string, string>;
}

/** Data fixes that came with a column in its migration; re-run when that column had to be added. */
const BACKFILLS: Record<string, string[]> = {
  // 006: leads auto-created before the column existed were named after their phone / raw jid.
  "lead.name_is_placeholder": [
    `UPDATE lead SET name_is_placeholder = 1
     WHERE display_name GLOB '+[0-9]*' OR display_name LIKE '%@lid'
        OR display_name LIKE '%@c.us' OR display_name LIKE '%@s.whatsapp.net'`,
  ],
};

const refCache = new Map<string, RefSchema>();

function migrationFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
}

/** Strip `-- …` line comments so the ALTER regex never reads into a comment. */
function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

export function referenceSchema(dir: string): RefSchema {
  const cached = refCache.get(dir);
  if (cached) return cached;
  const conn = new BetterSqlite3(":memory:");
  const addColumnDefs = new Map<string, string>();
  try {
    for (const file of migrationFiles(dir)) {
      const sql = readFileSync(join(dir, file), "utf8");
      conn.exec(sql);
      const re = /ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+(?:COLUMN\s+)?"?(\w+)"?\s+([^;]*);/gi;
      for (const m of stripComments(sql).matchAll(re)) {
        addColumnDefs.set(`${m[1]}.${m[2]}`, `"${m[2]}" ${m[3]!.trim()}`);
      }
    }
    const tables = new Map<string, string>();
    const columns = new Map<string, RefColumn[]>();
    const indexes = new Map<string, { table: string; sql: string }>();
    const rows = conn
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid")
      .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
    for (const r of rows) {
      if (r.type === "table" && r.sql) {
        tables.set(r.name, r.sql);
        columns.set(r.name, conn.prepare(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?)`).all(r.name) as RefColumn[]);
      } else if (r.type === "index" && r.sql) {
        indexes.set(r.name, { table: r.tbl_name, sql: r.sql });
      }
    }
    const ref = { tables, columns, indexes, addColumnDefs };
    refCache.set(dir, ref);
    return ref;
  } finally {
    conn.close();
  }
}

function ifNotExists(createSql: string): string {
  return createSql.replace(/^\s*CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+(?!IF\s+NOT\s+EXISTS)/i, (_m, u, kind) => `CREATE ${u ?? ""}${kind} IF NOT EXISTS `);
}

function rebuiltColumnDef(c: RefColumn): string {
  let def = `"${c.name}"${c.type ? ` ${c.type}` : ""}`;
  if (c.dflt_value != null) def += ` DEFAULT ${c.dflt_value}`;
  if (c.notnull && c.dflt_value != null) def += " NOT NULL";
  return def;
}

export interface SchemaRepairReport {
  /** what was added, e.g. "column desk_policy.opt_out_keywords" */
  repaired: string[];
  /** what could not be added, with the database error */
  failed: string[];
}

export async function repairSchemaDrift(db: Db, migrationsDir: string): Promise<SchemaRepairReport> {
  const ref = referenceSchema(migrationsDir);
  const report: SchemaRepairReport = { repaired: [], failed: [] };

  // One round trip (matters on Turso): every table with its columns, and every index.
  const rows = (await db
    .prepare(
      `SELECT m.type AS type, m.name AS name, p.name AS col
       FROM sqlite_schema m LEFT JOIN pragma_table_info(m.name) p ON m.type = 'table'
       WHERE m.type IN ('table', 'index')`
    )
    .all()) as { type: string; name: string; col: string | null }[];
  const haveCols = new Map<string, Set<string>>();
  const haveIndexes = new Set<string>();
  for (const r of rows) {
    if (r.type === "index") haveIndexes.add(r.name);
    else {
      let set = haveCols.get(r.name);
      if (!set) haveCols.set(r.name, (set = new Set()));
      if (r.col) set.add(r.col);
    }
  }

  const attempt = async (what: string, sqls: string[]) => {
    try {
      for (const sql of sqls) await db.execScript(sql);
      report.repaired.push(what);
    } catch (err) {
      report.failed.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  for (const [table, createSql] of ref.tables) {
    if (haveCols.has(table)) continue;
    await attempt(`table ${table}`, [ifNotExists(createSql)]);
    haveCols.set(table, new Set((ref.columns.get(table) ?? []).map((c) => c.name)));
  }

  for (const [table, cols] of ref.columns) {
    const have = haveCols.get(table);
    if (!have) continue;
    for (const c of cols) {
      if (have.has(c.name)) continue;
      const key = `${table}.${c.name}`;
      const def = ref.addColumnDefs.get(key) ?? rebuiltColumnDef(c);
      await attempt(`column ${key}`, [`ALTER TABLE "${table}" ADD COLUMN ${def}`, ...(BACKFILLS[key] ?? [])]);
    }
  }

  for (const [name, idx] of ref.indexes) {
    if (haveIndexes.has(name)) continue;
    await attempt(`index ${name}`, [ifNotExists(idx.sql)]);
  }

  return report;
}
