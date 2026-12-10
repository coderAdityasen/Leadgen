import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { stageNameKey } from "../src/stageDelete.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";
import { deleteDoneText, deletePlan, deleteUrl } from "../../web/src/stageDelete.js";
import { DISABLED_REASON } from "../../web/src/automationRules.js";

// 2026-12-10 complaint (packers & movers, Gurugram): the team made "Survey Done" twice and an
// old "Waiting" column held 1,300 stale enquiries. There was no way to delete a stage (no route,
// no button) and two stages could share a name, so imports by stage name and rule pickers got
// confused. Now: DELETE /stages/:id moves its leads (incl. archived) to a chosen stage, turns off
// rules that use it, compacts positions; duplicate stage names are refused.

describe("stage delete", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string; position: number }[];

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Shifting Saathi Packers",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;
  });
  afterEach(async () => {
    await app.close();
  });

  const api = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/v1${url}`, headers, ...(payload !== undefined ? { payload: payload as any } : {}) });
  const byName = (name: string) => stages.find((s) => s.name === name)!.id;
  let phoneN = 0;
  async function lead(name: string, stageId: string) {
    phoneN++;
    const res = await api("POST", "/leads", { displayName: name, phoneE164: `+9198100${String(phoneN).padStart(5, "0")}`, stageId });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  it("deletes an empty stage and compacts positions", async () => {
    const res = await api("DELETE", `/stages/${byName("Waiting")}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ deleted: { name: "Waiting" }, movedLeads: 0, movedTo: null, rulesDisabled: [] });
    const after = (await api("GET", "/stages")).json().items;
    expect(after.map((s: any) => [s.name, s.position])).toEqual([["New", 0], ["Contacted", 1], ["Won", 2], ["Lost", 3]]);
    // new stage goes to the end without a position clash
    expect((await api("POST", "/stages", { name: "Survey Done" })).json().position).toBe(4);
  });

  it("refuses a stage with leads until a target is chosen, then moves active and archived leads", async () => {
    const waiting = byName("Waiting");
    const contacted = byName("Contacted");
    const a = await lead("Rohit Malhotra", waiting);
    const b = await lead("Neha Arora", waiting);
    const old = await lead("Old enquiry", waiting);
    expect((await api("POST", `/leads/${old}/archive`, {})).statusCode).toBeLessThan(300);
    const keep = await lead("Other", contacted);

    const usage = (await api("GET", `/stages/${waiting}/usage`)).json();
    expect(usage).toMatchObject({ name: "Waiting", leads: 2, archivedLeads: 1, stageCount: 5 });

    const refused = await api("DELETE", `/stages/${waiting}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("stage_has_leads");
    expect(refused.json().error.message).toMatch(/3 leads \(1 archived\)/);

    expect((await api("DELETE", `/stages/${waiting}?moveTo=${waiting}`)).statusCode).toBe(400);
    expect((await api("DELETE", `/stages/${waiting}?moveTo=stg_nope`)).statusCode).toBe(400);
    expect((await api("DELETE", `/stages/${waiting}`, { moveToStageId: 42 })).statusCode).toBe(400);

    const before = Date.now();
    const ok = await api("DELETE", `/stages/${waiting}`, { moveToStageId: contacted });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ movedLeads: 3, movedTo: { id: contacted, name: "Contacted" } });

    const rows = (await db.prepare("SELECT id, stage_id, stage_changed_at, archived_at FROM lead").all()) as any[];
    for (const r of rows) expect(r.stage_id).toBe(contacted);
    const aRow = rows.find((r) => r.id === a)!;
    expect(Number(aRow.stage_changed_at)).toBeGreaterThanOrEqual(before);
    expect(rows.find((r) => r.id === b)).toBeTruthy();
    expect(rows.find((r) => r.id === keep)).toBeTruthy();
    expect((await api("GET", "/stages")).json().items).toHaveLength(4);
    // the moved lead is still on the board in its new stage
    const board = (await api("GET", "/leads/board")).json();
    expect(board.stages.find((s: any) => s.id === contacted).count).toBe(3);
    // cleanup move is not a sales step: no "enters a stage" automation event
    const ev = (await db.prepare("SELECT COUNT(*) AS n FROM automation_event").get()) as { n: number };
    expect(Number(ev.n)).toBe(0);
  });

  it("turns off rules that use the stage (trigger, move-to, only-if) and keeps them off", async () => {
    const waiting = byName("Waiting");
    const contacted = byName("Contacted");
    const lost = byName("Lost");
    const mk = async (rule: unknown) => {
      const r = await api("POST", "/automation-rules", rule);
      expect(r.statusCode).toBe(201);
      return r.json().rule.id as string;
    };
    const trig = await mk({ name: "Waiting → Lost", trigger: { type: "stage_entered", stageId: waiting }, actions: { moveStageId: lost } });
    const mv = await mk({ name: "Replied → Waiting", trigger: { type: "lead_replied" }, actions: { moveStageId: waiting } });
    const cond = await mk({ name: "Replied in Waiting → Contacted", trigger: { type: "lead_replied" }, conditions: { stageIds: [waiting] }, actions: { moveStageId: contacted } });
    const other = await mk({ name: "Replied → Contacted", trigger: { type: "lead_replied" }, actions: { moveStageId: contacted } });

    const usage = (await api("GET", `/stages/${waiting}/usage`)).json();
    expect(usage.rules.map((r: any) => [r.name, r.uses])).toEqual([
      ["Waiting → Lost", ["trigger"]],
      ["Replied → Waiting", ["move"]],
      ["Replied in Waiting → Contacted", ["condition"]],
    ]);

    const res = await api("DELETE", `/stages/${waiting}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().rulesDisabled.map((r: any) => r.id).sort()).toEqual([trig, mv, cond].sort());

    const rules = (await api("GET", "/automation-rules")).json().items as any[];
    for (const id of [trig, mv, cond]) {
      const r = rules.find((x) => x.id === id);
      expect(r.enabled).toBe(false);
      expect(r.disabledReason).toBe("stage_deleted");
    }
    expect(rules.find((x) => x.id === other).enabled).toBe(true);
    // turning it back on without picking a new stage is refused by rule validation
    const back = await api("PATCH", `/automation-rules/${mv}`, { enabled: true });
    expect(back.statusCode).toBe(400);
    expect(back.json().error.message).toMatch(/no longer exists/);
  });

  it("never deletes the last stage and 404s an unknown one", async () => {
    expect((await api("DELETE", "/stages/stg_nope")).statusCode).toBe(404);
    expect((await api("GET", "/stages/stg_nope/usage")).statusCode).toBe(404);
    for (const s of stages.slice(1)) expect((await api("DELETE", `/stages/${s.id}`)).statusCode).toBe(200);
    const last = await api("DELETE", `/stages/${stages[0]!.id}`);
    expect(last.statusCode).toBe(409);
    expect(last.json().error.code).toBe("last_stage");
    // inbound / import still have a first stage
    expect((await api("GET", "/stages")).json().items).toEqual([{ id: stages[0]!.id, name: "New", position: 0 }]);
  });

  it("refuses duplicate stage names on add and rename (case and spaces ignored)", async () => {
    expect(stageNameKey("  Survey   Done ")).toBe("survey done");
    expect((await api("POST", "/stages", { name: "Survey Done" })).statusCode).toBe(201);
    const dup = await api("POST", "/stages", { name: "survey  done" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("stage_name_taken");
    expect(dup.json().error.message).toMatch(/Survey Done/);
    expect((await api("PATCH", `/stages/${byName("Waiting")}`, { name: "WON" })).statusCode).toBe(409);
    // renaming a stage to its own name (other case) is fine
    expect((await api("PATCH", `/stages/${byName("Waiting")}`, { name: "waiting" })).statusCode).toBe(200);
  });
});

describe("web stage delete helpers", () => {
  const stages = [
    { id: "s1", name: "New" },
    { id: "s2", name: "Waiting" },
    { id: "s3", name: "Won" },
  ];
  it("asks for a target only when leads are in the stage and lists rules", () => {
    const empty = deletePlan({ id: "s2", name: "Waiting", leads: 0, archivedLeads: 0, stageCount: 3, rules: [] }, stages);
    expect(empty).toMatchObject({ blocked: null, needsTarget: false, lines: ["No leads are in “Waiting”."] });
    expect(empty.targets.map((t) => t.id)).toEqual(["s1", "s3"]);
    const full = deletePlan(
      { id: "s2", name: "Waiting", leads: 1300, archivedLeads: 12, stageCount: 3, rules: [{ id: "r1", name: "Waiting → Lost", enabled: true, uses: ["trigger"] }, { id: "r2", name: "Off", enabled: false, uses: ["move"] }] },
      stages,
    );
    expect(full.needsTarget).toBe(true);
    expect(full.lines[0]).toMatch(/^1,312 leads \(12 archived\) will move/);
    expect(full.lines[1]).toBe("1 automation rule uses this stage and will be turned off: “Waiting → Lost”. Edit it and turn it back on.");
    expect(deletePlan({ id: "s1", name: "New", leads: 0, archivedLeads: 0, stageCount: 1, rules: [] }, [stages[0]!]).blocked).toMatch(/only stage/);
  });
  it("writes the toast and the URL", () => {
    expect(deleteDoneText({ deleted: { id: "s2", name: "Waiting" }, movedLeads: 1300, movedTo: { id: "s1", name: "New" }, rulesDisabled: [{ id: "r", name: "x" }] }))
      .toBe("Stage “Waiting” deleted. 1,300 leads moved to “New”. 1 rule turned off (Automations shows “Needs attention”).");
    expect(deleteDoneText({ deleted: { id: "s2", name: "Waiting" }, movedLeads: 0, movedTo: null, rulesDisabled: [] })).toBe("Stage “Waiting” deleted.");
    expect(deleteUrl("stg_1", null)).toBe("/api/v1/stages/stg_1");
    expect(deleteUrl("stg_1", "stg 2")).toBe("/api/v1/stages/stg_1?moveTo=stg%202");
    expect(DISABLED_REASON["stage_deleted"]).toMatch(/stage it uses was deleted/);
  });
});
