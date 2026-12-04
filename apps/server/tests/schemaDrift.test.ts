import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../src/app.js";
import { openDb, DEFAULT_MIGRATIONS_DIR, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { effectiveOptOutKeywords, DEFAULT_OPT_OUT_KEYWORDS } from "../src/optOut.js";
import { setupAdmin } from "./helpers.js";
import type { FastifyInstance } from "fastify";

// Bug N11: a live account database had schema_migration version 6 recorded but none of the
// desk_policy columns 006 adds, so PUT /desk-policy and every inbound message failed with
// "no such column: opt_out_keywords" and nothing ever healed it.

/**
 * A database file that went through 001-005, then had "version 6" recorded by a different
 * 006 file (so the real 006 is skipped forever by the version check).
 */
async function driftedDbFile(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "leaddesk-drift-"));
  const early = join(dir, "migrations");
  mkdirSync(early);
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^00[1-5]_/.test(f))) {
    copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(early, f));
  }
  writeFileSync(join(early, "006_something_else.sql"), "CREATE TABLE IF NOT EXISTS unrelated_006 (id INTEGER);\n");
  const file = join(dir, "tenant.sqlite");
  const db = await openDb({ path: file, migrationsDir: early });
  const now = Date.now();
  // A lead auto-created from WhatsApp before 006: named after its phone number.
  await db.prepare("INSERT INTO lead (id, display_name, stage_id, created_at, updated_at) VALUES ('led_old', '+919800000001', 'stg_new', ?, ?)").run(now, now);
  await db.close();
  return file;
}

async function columnsOf(db: Db, table: string): Promise<string[]> {
  return ((await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()) as { name: string }[]).map((r) => r.name);
}

describe("schema drift repair (N11)", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("adds the 006 columns, indexes and backfill that a skipped migration never created", async () => {
    const file = await driftedDbFile();
    const db = await openDb({ path: file });
    const versions = ((await db.prepare("SELECT version FROM schema_migration ORDER BY version").all()) as { version: number }[]).map((r) => r.version);
    expect(versions).toContain(6);
    expect(Math.max(...versions)).toBeGreaterThanOrEqual(13);

    const policyCols = await columnsOf(db, "desk_policy");
    for (const c of ["opt_out_keywords", "opt_in_keywords", "stop_sequence_on_reply", "name_fallback", "automation_rules_paused"]) {
      expect(policyCols, c).toContain(c);
    }
    const leadCols = await columnsOf(db, "lead");
    for (const c of ["do_not_message_reason", "do_not_message_at", "wa_contact_name", "name_is_placeholder"]) expect(leadCols, c).toContain(c);

    expect(db.schemaRepair.failed).toEqual([]);
    expect(db.schemaRepair.repaired).toEqual(
      expect.arrayContaining([
        "column desk_policy.opt_out_keywords",
        "column desk_policy.opt_in_keywords",
        "column desk_policy.stop_sequence_on_reply",
        "column lead.name_is_placeholder",
        "index idx_outbound_queue_status_kind_due",
      ])
    );
    // The column default from 006 is applied to the existing policy row.
    const p = (await db.prepare("SELECT opt_out_keywords, stop_sequence_on_reply FROM desk_policy WHERE id = 1").get()) as {
      opt_out_keywords: string;
      stop_sequence_on_reply: number;
    };
    expect(p.opt_out_keywords.split(",")).toContain("stop");
    expect(p.stop_sequence_on_reply).toBe(1);
    // ... and 006's data backfill ran for the column it came with.
    const lead = (await db.prepare("SELECT name_is_placeholder FROM lead WHERE id = 'led_old'").get()) as { name_is_placeholder: number };
    expect(lead.name_is_placeholder).toBe(1);
    await db.close();

    // Idempotent: the next open finds nothing to do.
    const again = await openDb({ path: file });
    expect(again.schemaRepair).toEqual({ repaired: [], failed: [] });
    await again.close();
  });

  it("a healthy database is left alone", async () => {
    const db = await openDb({ path: ":memory:" });
    expect(db.schemaRepair).toEqual({ repaired: [], failed: [] });
    await db.close();
  });

  it("Settings save and STOP work on a drifted database after it heals", async () => {
    const db = await openDb({ path: await driftedDbFile() });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    const headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };

    const put = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: {} });
    expect(put.statusCode).toBe(200);
    expect(put.json().optOutKeywords).toContain("stop");
    const status = (await app.inject({ method: "GET", url: "/api/v1/status", headers })).json();
    expect(status.schemaRepair.repaired).toContain("column desk_policy.opt_out_keywords");
    expect(status.red).not.toContain("schema_drift");
  });
});

describe("inbound and policy survive missing desk_policy columns (N11 guards)", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("empty or missing opt-out list falls back to the default STOP keywords", () => {
    expect(effectiveOptOutKeywords("")).toEqual(DEFAULT_OPT_OUT_KEYWORDS);
    expect(effectiveOptOutKeywords(null)).toEqual(DEFAULT_OPT_OUT_KEYWORDS);
    expect(effectiveOptOutKeywords(undefined)).toEqual(DEFAULT_OPT_OUT_KEYWORDS);
    expect(effectiveOptOutKeywords(" , ")).toEqual(DEFAULT_OPT_OUT_KEYWORDS);
    expect(effectiveOptOutKeywords("ruko")).toEqual(["ruko"]);
  });

  it("stores a customer STOP and opts the lead out even when the keyword columns are gone", async () => {
    const db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    const headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    // Simulate the live drift on an already-open database.
    for (const c of ["opt_out_keywords", "opt_in_keywords", "stop_sequence_on_reply"]) {
      await db.prepare(`ALTER TABLE desk_policy DROP COLUMN ${c}`).run();
    }
    const get = await app.inject({ method: "GET", url: "/api/v1/desk-policy", headers });
    expect(get.json().optOutKeywords).toEqual(DEFAULT_OPT_OUT_KEYWORDS);

    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_1', 'D', ?, ?, ?, 1)").run(sha256("dev-token-n11-123456"), now, now);
    const phone = "919811112222";
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: "Bearer dev-token-n11-123456" },
      payload: {
        waMessageId: `false_${phone}@c.us_n11`, chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null,
        senderPhoneUser: phone, fromMe: false, body: "STOP", waTimestamp: new Date().toISOString(), chatKind: "direct",
        fromJid: `${phone}@c.us`, toJid: "operator@c.us",
      },
    });
    expect(res.statusCode).toBeLessThan(300);
    const lead = (await db.prepare("SELECT l.do_not_message FROM lead l JOIN phone_identity p ON p.lead_id = l.id WHERE p.e164 = ?").get(`+${phone}`)) as { do_not_message: number };
    expect(lead.do_not_message).toBe(1);
    const msgs = (await db.prepare("SELECT COUNT(*) AS n FROM message_log WHERE body = 'STOP'").get()) as { n: number };
    expect(msgs.n).toBe(1);
  });
});
