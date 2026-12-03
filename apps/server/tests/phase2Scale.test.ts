import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { parseCsv, csvToImportRows } from "../src/csv.js";
import { normalizeImportPhone } from "../src/routes/bulk.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// grok/bug-fixing Phase 2: 10k+ leads (paged board, server filters, bulk, import).
describe("Phase 2 CSV helpers", () => {
  it("parses quotes, escaped quotes, CRLF and BOM", () => {
    expect(parseCsv('\ufeffa,b\r\n"x, y","say ""hi"""\n\n')).toEqual([["a", "b"], ["x, y", 'say "hi"']]);
  });
  it("maps header aliases and reports unknown columns", () => {
    const r = csvToImportRows("Full Name,Mobile Number,E-mail,City\nPriya,9876543210,p@x.in,Indore\n");
    expect(r.rows).toEqual([{ name: "Priya", phone: "9876543210", email: "p@x.in" }]);
    expect(r.unknownColumns).toEqual(["city"]);
  });
  it("normalises spreadsheet phones (national, with country code but no +, Excel quote)", () => {
    expect(normalizeImportPhone("98765 43210", "IN")).toBe("+919876543210");
    expect(normalizeImportPhone("919876543210", "IN")).toBe("+919876543210");
    expect(normalizeImportPhone("'+91 98765-43210", "IN")).toBe("+919876543210");
    expect(() => normalizeImportPhone("12345", "IN")).toThrow();
  });
});

describe("Phase 2 scale (10,200 leads)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];
  const DEMO_COUNT = 1840;
  const TOTAL = 10_200;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Rohit",
      timezone: "UTC",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;

    // Seed: the "Demo" stage (2nd) holds the OLDEST 1,840 leads; the rest are newer, in stage 1.
    const base = Date.now() - 400 * 24 * 3600_000;
    await db.transaction(async () => {
      for (let i = 0; i < TOTAL; i++) {
        const inDemo = i < DEMO_COUNT;
        const id = `led_${String(i).padStart(6, "0")}`;
        const at = base + i * 60_000;
        await db.prepare(`
          INSERT INTO lead (id, display_name, notes, stage_id, ai_enabled, require_approval, automation_paused, do_not_message,
                            created_at, updated_at, stage_changed_at)
          VALUES (?, ?, '', ?, 0, 0, 0, ?, ?, ?, ?)
        `).run(id, `Lead ${i}`, inDemo ? stages[1]!.id : stages[0]!.id, i % 10 === 0 ? 1 : 0, at, at, at);
        await db.prepare(`
          INSERT INTO phone_identity (id, lead_id, e164, is_primary, created_at) VALUES (?, ?, ?, 1, ?)
        `).run(`phn_${i}`, id, `+9198${String(i).padStart(8, "0")}`, at);
      }
    });
  }, 60_000);

  afterEach(async () => {
    await app.close();
  });

  const board = async (qs: string) => (await app.inject({ method: "GET", url: `/api/v1/leads/board${qs}`, headers })).json();

  it("board loads every stage (old stages are not starved) with true counts", async () => {
    const b = await board("");
    const demo = b.stages.find((s: any) => s.id === stages[1]!.id);
    expect(demo.count).toBe(DEMO_COUNT);
    expect(demo.matching).toBe(DEMO_COUNT);
    const demoCards = b.items.filter((l: any) => l.stageId === stages[1]!.id);
    expect(demoCards.length).toBe(50); // first page of THAT stage, even though all of them are older
    expect(b.nextCursors[stages[1]!.id]).toBeTruthy();
    expect(b.truncated).toBe(true);
  });

  it("paging one stage returns every lead exactly once", async () => {
    const seen = new Set<string>();
    let cursor: string | null = "";
    let pages = 0;
    while (cursor !== null) {
      const b: any = await board(`?stageId=${stages[1]!.id}&limit=500${cursor ? `&cursor=${cursor}` : ""}`);
      for (const l of b.items) {
        expect(seen.has(l.id)).toBe(false);
        expect(l.stageId).toBe(stages[1]!.id);
        seen.add(l.id);
      }
      cursor = b.nextCursor;
      pages++;
    }
    expect(seen.size).toBe(DEMO_COUNT);
    expect(pages).toBe(4);
  });

  it("filters run on the server and counts follow them", async () => {
    const b = await board(`?doNotMessage=yes`);
    const total = b.stages.reduce((n: number, s: any) => n + s.matching, 0);
    expect(total).toBe(TOTAL / 10);
    expect(b.items.every((l: any) => l.doNotMessage)).toBe(true);
    const demo = b.stages.find((s: any) => s.id === stages[1]!.id);
    expect(demo.matching).toBe(DEMO_COUNT / 10);
    expect(demo.count).toBe(DEMO_COUNT); // unfiltered total stays visible
  });

  it("'select all 1,840 in Demo' moves all of them in one bulk call", async () => {
    const t0 = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/leads/bulk",
      headers,
      payload: { filter: { stageId: stages[1]!.id }, action: "patch", patch: { stageId: stages[2]!.id } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ matched: DEMO_COUNT, changed: DEMO_COUNT, skippedCount: 0 });
    const b = await board("");
    expect(b.stages.find((s: any) => s.id === stages[1]!.id).count).toBe(0);
    expect(b.stages.find((s: any) => s.id === stages[2]!.id).count).toBe(DEMO_COUNT);
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 30_000);

  it("a bad bulk patch fails the whole request and changes nothing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/leads/bulk",
      headers,
      payload: { filter: { stageId: stages[1]!.id }, action: "patch", patch: { stageId: "stg_nope" } },
    });
    expect(res.statusCode).toBe(400);
    const b = await board("");
    expect(b.stages.find((s: any) => s.id === stages[1]!.id).count).toBe(DEMO_COUNT);
  });

  it("bulk archive / enroll / cancel by ids, with per-lead skip reasons", async () => {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "Fee reminder" } })).json();
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps: [{ delaySeconds: 0, body: "Hi {{display_name}}" }] } });
    const ids = ["led_000001", "led_000002", "led_000010"]; // led_000010 is do-not-message
    const enr = (await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { ids, action: "enroll", sequenceId: seq.id } })).json();
    expect(enr.changed).toBe(2);
    expect(enr.skipped).toEqual([{ id: "led_000010", reason: "do_not_message" }]);
    const again = (await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { ids, action: "enroll", sequenceId: seq.id } })).json();
    expect(again.changed).toBe(0);

    const inSeq = await board(`?inSequence=yes`);
    expect(inSeq.stages.reduce((n: number, s: any) => n + s.matching, 0)).toBe(2);

    const cancel = (await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { ids, action: "cancelSequence" } })).json();
    expect(cancel.changed).toBe(2);
    const arch = (await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { ids, action: "archive" } })).json();
    expect(arch.changed).toBe(3);
    expect((await board("")).stages.find((s: any) => s.id === stages[1]!.id).count).toBe(DEMO_COUNT - 3);
  });

  it("rejects bad bulk requests", async () => {
    for (const payload of [{ action: "nope", ids: ["x"] }, { action: "archive" }, { action: "archive", ids: [] }, { action: "enroll", ids: ["x"] }]) {
      const res = await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it("CSV import: dry run, dedupe (file + existing), invalid rows, stage by name", async () => {
    const csv = [
      "Name,Mobile,Email,Stage,Notes",
      `Priya,98765 43210,priya@x.in,${stages[1]!.name.toUpperCase()},"JEE, 2027"`,
      "Priya again,+91 98765-43210,,,",
      "Existing,+919800000005,,,",
      "Bad phone,12345,,,",
      "Bad mail,9876500001,not-an-email,,",
      ",9876500002,,,",
    ].join("\n");
    const dry = (await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { csv, dryRun: true } })).json();
    expect(dry).toMatchObject({ dryRun: true, total: 6, created: 0, wouldCreate: 2, duplicateCount: 2, invalidCount: 2 });
    expect(dry.duplicates.find((d: any) => d.phone === "+919800000005").existingLeadId).toBe("led_000005");
    expect(dry.invalid.map((x: any) => x.row)).toEqual([5, 6]);

    const real = (await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { csv } })).json();
    expect(real.created).toBe(2);
    const priya = (await app.inject({ method: "GET", url: "/api/v1/leads?q=Priya", headers })).json().items;
    expect(priya.length).toBe(1);
    expect(priya[0].stageId).toBe(stages[1]!.id); // stage matched by name, case-insensitive
    const noName = await db.prepare("SELECT display_name, name_is_placeholder FROM lead l JOIN phone_identity p ON p.lead_id = l.id WHERE p.e164 = '+919876500002'").get();
    expect(noName).toEqual({ display_name: "+919876500002", name_is_placeholder: 1 });
    // re-import is fully deduped
    const again = (await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { csv } })).json();
    expect(again.created).toBe(0);
  });

  it("imports 10,000 rows in one request", async () => {
    const lines = ["name,phone"];
    for (let i = 0; i < 10_000; i++) lines.push(`Import ${i},+9177${String(i).padStart(8, "0")}`);
    const t0 = Date.now();
    const res = await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { csv: lines.join("\n") } });
    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(10_000);
    expect(Date.now() - t0).toBeLessThan(30_000);
    const tooMany = await app.inject({
      method: "POST",
      url: "/api/v1/leads/import",
      headers,
      payload: { rows: Array.from({ length: 10_001 }, (_, i) => ({ phone: `+9166${String(i).padStart(8, "0")}` })) },
    });
    expect(tooMany.statusCode).toBe(400);
  }, 60_000);
});
