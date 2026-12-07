import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { csvCell, csvLine, deskDateTime, exportFileName, exportLeadsCsv, EXPORT_COLUMNS } from "../src/leadExport.js";
import { parseCsv, csvToImportRows } from "../src/csv.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// 2026-12-07 complaint (interior-design studio, Ahmedabad): 10,000 leads imported, but no way to
// get a filtered list out — not for the telecaller agency, the accountant, a Meta custom
// audience or an offline backup. GET /leads/export returns the board's filtered set as CSV.

describe("CSV export helpers", () => {
  it("quotes commas, quotes and newlines; guards formulas but keeps phone numbers", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell("Mehta, Riya")).toBe('"Mehta, Riya"');
    expect(csvCell('2BHK "sea view"')).toBe('"2BHK ""sea view"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("+919876543210")).toBe("+919876543210");
    expect(csvCell("+91 call me")).toBe("'+91 call me");
    expect(csvCell(42)).toBe("42");
    expect(csvLine(["a", null, "b,c"])).toBe('a,,"b,c"');
  });

  it("formats dates in the desk timezone", () => {
    const t = Date.parse("2026-12-07T08:35:00Z");
    expect(deskDateTime(t, "Asia/Kolkata")).toBe("2026-12-07 14:05");
    expect(deskDateTime(t, "UTC")).toBe("2026-12-07 08:35");
    expect(deskDateTime(null, "UTC")).toBe("");
    // 20:00 UTC on the 6th is already the 7th in India.
    expect(exportFileName(Date.parse("2026-12-06T20:00:00Z"), "Asia/Kolkata")).toBe("leads-2026-12-07.csv");
  });
});

describe("GET /leads/export", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];

  async function freshDesk() {
    const d = await openDb({ path: ":memory:" });
    const a = await buildApp({ db: d, logLevel: "silent" });
    const setupRes = await setupAdmin(a, {
      password: "supersecretpassword123",
      displayName: "Shah Interiors",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    const h = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    return { d, a, h };
  }

  beforeEach(async () => {
    ({ d: db, a: app, h: headers } = await freshDesk());
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url: `/api/v1${url}`, headers, payload: payload as any });
  const exportCsv = (qs = "") => app.inject({ method: "GET", url: `/api/v1/leads/export${qs}`, headers });
  const table = (body: string) => {
    expect(body.charCodeAt(0)).toBe(0xfeff);
    const rows = parseCsv(body);
    const head = rows[0]!;
    return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
  };

  async function lead(displayName: string, phone: string, extra: Record<string, unknown> = {}) {
    const res = await post("/leads", { displayName, phoneE164: phone, stageId: stages[0]!.id, ...extra });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  it("needs a login", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/leads/export" });
    expect(res.statusCode).toBe(401);
  });

  it("downloads every matching lead with import-compatible headers, desk-time dates and Hindi intact", async () => {
    const id = await lead("राहुल Verma, Bopal", "+919800000001", {
      source: "Meta ads", campaign: "Diwali 3BHK", tags: ["Modular kitchen", "VIP"],
      notes: 'Wants "Italian" finish\n=SUM(A1)', email: "rahul@example.com", company: "Verma Infra",
    });
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${id}`, headers, payload: { followUpAt: "2026-12-09T11:30:00+05:30", followUpNote: "site visit" } });
    await lead("Kavya", "+919800000002", { stageId: stages[1]!.id });

    const res = await exportCsv();
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(String(res.headers["content-disposition"])).toMatch(/^attachment; filename="leads-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers["x-leaddesk-export-rows"]).toBe("2");
    const rows = table(res.body);
    expect(Object.keys(rows[0]!)).toEqual([...EXPORT_COLUMNS]);
    const r = rows.find((x) => x["phone"] === "+919800000001")!;
    expect(r["name"]).toBe("राहुल Verma, Bopal");
    expect(r["stage"]).toBe(stages[0]!.name);
    expect(r["source"]).toBe("Meta ads");
    expect(r["campaign"]).toBe("Diwali 3BHK");
    expect(r["tags"]).toBe("modular kitchen; vip");
    expect(r["notes"]).toBe('Wants "Italian" finish\n=SUM(A1)');
    expect(r["follow_up_at"]).toBe("2026-12-09 11:30");
    expect(r["follow_up_note"]).toBe("site visit");
    expect(r["do_not_message"]).toBe("no");
    expect(r["email"]).toBe("rahul@example.com");
    expect(r["company"]).toBe("Verma Infra");
    expect(rows.find((x) => x["phone"] === "+919800000002")!["stage"]).toBe(stages[1]!.name);
  });

  it("uses the same filters as the board (stage, source, tag, search, do-not-message)", async () => {
    await lead("A", "+919800000011", { source: "Meta ads", tags: ["vip"] });
    await lead("B", "+919800000012", { source: "Google ads", tags: ["vip"] });
    await lead("C", "+919800000013", { source: "Meta ads", stageId: stages[1]!.id });
    const dnm = await lead("D", "+919800000014", { source: "Meta ads" });
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${dnm}`, headers, payload: { doNotMessage: true } });

    const names = async (qs: string) => table((await exportCsv(qs)).body).map((r) => r["name"]).sort();
    expect(await names("?source=Meta%20ads")).toEqual(["A", "C", "D"]);
    expect(await names(`?source=Meta%20ads&stageId=${stages[0]!.id}`)).toEqual(["A", "D"]);
    expect(await names("?tag=VIP")).toEqual(["A", "B"]);
    expect(await names("?q=980000001")).toEqual(["A", "B", "C", "D"]);
    expect(await names("?doNotMessage=no&source=Meta%20ads")).toEqual(["A", "C"]);
    const d = table((await exportCsv("?doNotMessage=yes")).body);
    expect(d.map((r) => r["do_not_message"])).toEqual(["yes"]);
  });

  it("skips archived unless asked, never exports merged-away duplicates, blanks placeholder names, counts hidden numbers", async () => {
    const keep = await lead("Keep", "+919800000021");
    const gone = await lead("Old copy", "+919800000022");
    const arch = await lead("Archived", "+919800000023");
    const hidden = await lead("+91 98000 00024", "+919800000024");
    await post(`/leads/${arch}/archive`, {});
    await db.prepare("UPDATE lead SET archived_at = ?, merged_into = ? WHERE id = ?").run(Date.now(), keep, gone);
    await db.prepare("DELETE FROM phone_identity WHERE lead_id = ?").run(hidden);

    const res = await exportCsv();
    const rows = table(res.body);
    expect(rows.map((r) => r["phone"]).sort()).toEqual(["", "+919800000021"]);
    expect(rows.find((r) => r["phone"] === "")!["name"]).toBe("");
    expect(res.headers["x-leaddesk-export-without-phone"]).toBe("1");

    const all = table((await exportCsv("?includeArchived=true")).body);
    expect(all.map((r) => r["phone"]).sort()).toEqual(["", "+919800000021", "+919800000023"]);
    expect(all.find((r) => r["phone"] === "+919800000023")!["archived"]).toBe("yes");
  });

  it("shows the running sequence", async () => {
    const id = await lead("Seq lead", "+919800000031");
    const seq = (await post("/sequences", { name: "Kitchen drip" })).json();
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps: [{ delaySeconds: 3600, body: "Hi {{first_name}}" }] } });
    const enr = await app.inject({ method: "POST", url: `/api/v1/sequences/${seq.id}/enrollments`, headers: { ...headers, "Idempotency-Key": "exp-1" }, payload: { leadId: id } });
    expect(enr.statusCode, enr.body).toBe(201);
    const rows = table((await exportCsv()).body);
    expect(rows[0]!["sequence"]).toBe("Kitchen drip");
  });

  it("exports 2,500 leads across pages without gaps or repeats, and caps at max", async () => {
    const lines = ["name,phone,stage"];
    for (let i = 0; i < 2500; i++) lines.push(`Lead ${i},+9197${String(i).padStart(8, "0")},${stages[i % 2]!.name}`);
    const imp = await post("/leads/import", { csv: lines.join("\n") });
    expect(imp.statusCode).toBe(200);

    const res = await exportCsv();
    expect(res.headers["x-leaddesk-export-rows"]).toBe("2500");
    expect(res.headers["x-leaddesk-export-truncated"]).toBe("false");
    const phones = new Set(table(res.body).map((r) => r["phone"]));
    expect(phones.size).toBe(2500);

    const capped = await exportLeadsCsv(db, {}, 1200);
    expect(capped.rows).toBe(1200);
    expect(capped.truncated).toBe(true);
    const exact = await exportLeadsCsv(db, {}, 2500);
    expect(exact.truncated).toBe(false);
  });

  it("round-trips: the exported file imports into another desk with the same leads", async () => {
    await lead("Riya Shah", "+919800000041", { source: "Meta ads", tags: ["vip", "3bhk"], notes: "budget 12L, wants, commas" });
    await lead("Amit", "+919800000042", { stageId: stages[1]!.id, campaign: "Navratri" });
    const csv = (await exportCsv()).body;
    expect(csvToImportRows(csv).columns).toEqual(expect.arrayContaining(["name", "phone", "stage", "source", "campaign", "tags", "notes"]));

    const other = await freshDesk();
    try {
      const imp = await other.a.inject({ method: "POST", url: "/api/v1/leads/import", headers: other.h, payload: { csv } });
      expect(imp.statusCode).toBe(200);
      const back = table((await other.a.inject({ method: "GET", url: "/api/v1/leads/export", headers: other.h })).body);
      const riya = back.find((r) => r["phone"] === "+919800000041")!;
      expect(riya["name"]).toBe("Riya Shah");
      expect(riya["source"]).toBe("Meta ads");
      expect(riya["tags"]).toBe("3bhk; vip");
      expect(riya["notes"]).toBe("budget 12L, wants, commas");
      const amit = back.find((r) => r["phone"] === "+919800000042")!;
      expect(amit["stage"]).toBe(stages[1]!.name);
      expect(amit["campaign"]).toBe("Navratri");
    } finally {
      await other.a.close();
    }
  });
});
