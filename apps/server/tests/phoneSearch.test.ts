import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { phoneSearchDigits, phoneSearchCondition } from "../src/crm.js";
import { exportLeadsCsv } from "../src/leadExport.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// 2026-12-09 complaint (tour & travel agency, Udaipur): a customer called back from
// "098290 12345" and from his office number saved on his lead; the telecaller searched both
// and got "no leads", then "Add lead" said the number already exists. Search only matched the
// digits as typed ("09829012345" is not inside "+919829012345") and only the primary number.

describe("phoneSearchDigits", () => {
  it("drops the Indian trunk 0 and the international 00", () => {
    expect(phoneSearchDigits("098290 12345")).toBe("9829012345");
    expect(phoneSearchDigits("0091 98290-12345")).toBe("919829012345");
    expect(phoneSearchDigits("+91 98290 12345")).toBe("919829012345");
    expect(phoneSearchDigits("12345")).toBe("12345");
  });
  it("keeps a bare 0 / 00 and returns null without digits", () => {
    expect(phoneSearchDigits("0")).toBe("0");
    expect(phoneSearchDigits("00")).toBe("00");
    expect(phoneSearchDigits("Rathore")).toBeNull();
    expect(phoneSearchCondition("Rathore")).toBeNull();
    expect(phoneSearchCondition("098290")!.params).toEqual(["%98290%"]);
  });
});

describe("phone search on the board, list, bulk and export", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stageId: string;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Mewar Holidays",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
  });
  afterEach(async () => {
    await app.close();
  });

  const get = async (url: string) => (await app.inject({ method: "GET", url: `/api/v1${url}`, headers })).json();
  const names = (r: any) => r.items.map((l: any) => l.displayName).sort();
  async function lead(displayName: string, phone: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName, phoneE164: phone, stageId } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  it("finds a lead by its number typed with a leading 0, 00 or spaces", async () => {
    await lead("Vikram Rathore", "+919829012345");
    await lead("Neha Jain", "+919414055555");
    for (const q of ["098290 12345", "09829012345", "0091 98290 12345", "+91-98290-12345", "98290 12345", "12345"]) {
      expect(names(await get(`/leads/board?q=${encodeURIComponent(q)}`)), q).toEqual(["Vikram Rathore"]);
    }
    // Plain-name search still works and does not match phones.
    expect(names(await get("/leads/board?q=neha"))).toEqual(["Neha Jain"]);
  });

  it("finds a lead by a second number added on the lead page", async () => {
    const id = await lead("Vikram Rathore", "+919829012345");
    await lead("Other", "+919414055555");
    const add = await app.inject({ method: "POST", url: `/api/v1/leads/${id}/phones`, headers, payload: { e164: "0294 241 1234" } });
    expect(add.statusCode).toBe(201);
    expect(add.json().primary).toBe(false);

    const q = encodeURIComponent("0294 2411234");
    const board = await get(`/leads/board?q=${q}`);
    expect(names(board)).toEqual(["Vikram Rathore"]);
    expect(board.stages.find((s: any) => s.id === stageId).matching).toBe(1);
    // Paged list and CSV export use the same matching (the extension board calls getBoard too).
    expect(names(await get(`/leads?q=${q}`))).toEqual(["Vikram Rathore"]);
    const csv = await exportLeadsCsv(db, { q: "0294 2411234" });
    expect(csv.rows).toBe(1);
    expect(csv.csv).toContain("Vikram Rathore");
  });

  it("GET /leads (paged list) matches '098290 12345' too", async () => {
    await lead("Vikram Rathore", "+919829012345");
    expect(names(await get(`/leads?q=${encodeURIComponent("098290 12345")}`))).toEqual(["Vikram Rathore"]);
    expect(names(await get(`/leads?q=vikram`))).toEqual(["Vikram Rathore"]);
  });

  it("bulk 'select all matching' by phone search counts the second number", async () => {
    const id = await lead("Vikram Rathore", "+919829012345");
    await app.inject({ method: "POST", url: `/api/v1/leads/${id}/phones`, headers, payload: { e164: "+919001112222" } });
    await lead("Other", "+919414055555");
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/leads/bulk",
      headers,
      payload: { filter: { q: "09001112222" }, action: "patch", patch: { addTags: ["callback"] } },
    });
    expect(r.statusCode).toBe(200);
    expect(names(await get("/leads/board?tag=callback"))).toEqual(["Vikram Rathore"]);
  });

  it("adding an existing number says which lead has it", async () => {
    const a = await lead("Vikram Rathore", "+919829012345");
    const b = await lead("Neha Jain", "+919414055555");
    const dup = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Vikram 2", phoneE164: "098290 12345", stageId } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.message).toContain("Vikram Rathore");
    expect(dup.json().error.details.leadId).toBe(a);

    const other = await app.inject({ method: "POST", url: `/api/v1/leads/${b}/phones`, headers, payload: { e164: "+919829012345" } });
    expect(other.statusCode).toBe(409);
    expect(other.json().error.message).toContain("Vikram Rathore");
    expect(other.json().error.details.leadId).toBe(a);
    const same = await app.inject({ method: "POST", url: `/api/v1/leads/${a}/phones`, headers, payload: { e164: "+919829012345" } });
    expect(same.statusCode).toBe(409);
    expect(same.json().error.message).toBe("This lead already has that number.");
  });
});
