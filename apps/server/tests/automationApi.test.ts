import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { automationIdle, drainAutomation } from "../src/automation.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// Automation rules API, stage 2.
describe("automation rules API", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "US" });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
  });
  afterEach(async () => {
    await automationIdle(db);
    await app.close();
  });

  const api = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/v1${url}`, headers, payload: payload as any });
  async function sequence(name: string) {
    const seq = (await api("POST", "/sequences", { name })).json();
    await api("PUT", `/sequences/${seq.id}/steps`, { steps: [{ delaySeconds: 0, body: `${name}!` }] });
    return seq.id as string;
  }
  let n = 0;
  async function lead(stageId = "stg_new") {
    n++;
    return (await api("POST", "/leads", { displayName: `L${n}`, phoneE164: `+1212555${String(2000 + n)}`, stageId })).json().id as string;
  }

  it("needs a session", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/automation-rules" });
    expect(r.statusCode).toBe(401);
  });

  it("create, list with stats, update, reorder, delete", async () => {
    const welcome = await sequence("Welcome");
    const c = await api("POST", "/automation-rules", {
      name: "New enquiry → Welcome",
      trigger: { type: "lead_created" },
      conditions: { createdVia: ["inbound", "manual"] },
      actions: { enroll: { sequenceId: welcome } },
    });
    expect(c.statusCode, c.body).toBe(201);
    const id = c.json().rule.id;
    expect(c.json().rule).toMatchObject({ enabled: true, runLimit: "once_per_lead", actions: { enroll: { sequenceId: welcome, ifEnrolled: "skip" } } });

    const r2 = (await api("POST", "/automation-rules", { name: "Replied", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" }, runLimit: "every_time" })).json().rule;

    await lead();
    await automationIdle(db);
    await drainAutomation(db);
    const list = (await api("GET", "/automation-rules")).json();
    expect(list.items.map((r: any) => r.id)).toEqual([id, r2.id]);
    expect(list.items[0].stats7d).toMatchObject({ applied: 1, skipped: 0 });
    expect(list.paused).toBe(false);
    expect(list.actionsLast24h).toBe(1);

    const p = await api("PATCH", `/automation-rules/${id}`, { enabled: false });
    expect(p.json().rule.enabled).toBe(false);
    expect(p.json().rule.name).toBe("New enquiry → Welcome"); // unchanged fields kept

    const re = await api("POST", "/automation-rules/reorder", { ids: [r2.id, id] });
    expect(re.json().items.map((r: any) => r.id)).toEqual([r2.id, id]);
    expect((await api("POST", "/automation-rules/reorder", { ids: [id] })).statusCode).toBe(400);

    expect((await api("DELETE", `/automation-rules/${id}`)).statusCode).toBe(204);
    expect((await api("DELETE", `/automation-rules/${id}`)).statusCode).toBe(404);
    // history kept
    const runs = (await api("GET", "/automation-runs")).json();
    expect(runs.items[0]).toMatchObject({ outcome: "applied", ruleName: "(deleted rule)" });
  });

  it("validation: errors block, warnings come back", async () => {
    const fee = await sequence("Fee reminder");
    const self = await api("POST", "/automation-rules", { name: "x", trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { moveStageId: "stg_waiting" } });
    expect(self.statusCode).toBe(400);
    expect(self.json().error.message).toMatch(/same stage/);
    expect((await api("POST", "/automation-rules", { name: "x", trigger: { type: "stage_entered", stageId: "stg_nope" }, actions: { moveStageId: "stg_won" } })).statusCode).toBe(400);
    await api("PATCH", `/sequences/${fee}`, { enabled: false });
    expect((await api("POST", "/automation-rules", { name: "x", trigger: { type: "lead_replied" }, actions: { enroll: { sequenceId: fee } } })).json().error.message).toMatch(/turned off/);
    await api("PATCH", `/sequences/${fee}`, { enabled: true });

    // loop: waiting -> start Fee (every time); Fee unanswered -> move to waiting (every time) = error
    const a = await api("POST", "/automation-rules", { name: "a", trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } }, runLimit: "every_time" });
    expect(a.statusCode).toBe(201);
    const loop = await api("POST", "/automation-rules/validate", { rule: { name: "b", trigger: { type: "sequence_finished_no_reply", sequenceId: fee }, actions: { moveStageId: "stg_waiting" }, runLimit: "every_time" } });
    expect(loop.json().errors[0]).toMatch(/loop/);
    const mixed = await api("POST", "/automation-rules", { name: "b", trigger: { type: "sequence_finished_no_reply", sequenceId: fee }, actions: { moveStageId: "stg_waiting" } });
    expect(mixed.statusCode).toBe(201);
    expect(mixed.json().warnings.join(" ")).toMatch(/loop/);

    // shadowed
    const sh = await api("POST", "/automation-rules", { name: "c", trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { moveStageId: "stg_won" } });
    expect(sh.json().warnings.join(" ")).toMatch(/above this rule/);
  });

  it("warns when new leads per day exceed the automated cap", async () => {
    const welcome = await sequence("Welcome");
    await api("PUT", "/desk-policy", { dailyAutomatedCap: 1 });
    const now = Date.now();
    await db.transaction(async () => {
      for (let i = 0; i < 40; i++) {
        await db.prepare("INSERT INTO lead (id, display_name, notes, stage_id, created_at, updated_at) VALUES (?, 'x', '', 'stg_new', ?, ?)").run(`led_c${i}`, now - i * 3600_000, now);
      }
    });
    const v = await api("POST", "/automation-rules/validate", { rule: { name: "w", trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: welcome } } } });
    expect(v.json().warnings.join(" ")).toMatch(/new leads a day/);
  });

  it("re-enabling a rule whose sequence is still off is refused; off rules can still be edited", async () => {
    const fee = await sequence("Fee reminder");
    const id = (await api("POST", "/automation-rules", { name: "a", trigger: { type: "lead_replied" }, actions: { enroll: { sequenceId: fee } } })).json().rule.id;
    await api("PATCH", `/sequences/${fee}`, { enabled: false });
    const listed = (await api("GET", "/automation-rules")).json().items[0];
    expect(listed).toMatchObject({ enabled: false, disabledReason: "sequence_disabled" });
    expect((await api("PATCH", `/automation-rules/${id}`, { enabled: true })).statusCode).toBe(400);
    expect((await api("PATCH", `/automation-rules/${id}`, { name: "renamed" })).statusCode).toBe(200);
    await api("PATCH", `/sequences/${fee}`, { enabled: true });
    const on = await api("PATCH", `/automation-rules/${id}`, { enabled: true });
    expect(on.json().rule).toMatchObject({ enabled: true, disabledReason: null });
  });

  it("backfill: preview count equals queued; a second run queues nothing; targets this rule only", async () => {
    const welcome = await sequence("Welcome");
    const other = await sequence("Other");
    const ids = [await lead(), await lead(), await lead()];
    await db.prepare("UPDATE lead SET created_at = ? WHERE id = ?").run(Date.now() - 40 * 86400_000, ids[2]); // too old
    // A rule above it for the same trigger would win on a live event; backfill still targets "Welcome".
    await api("POST", "/automation-rules", { name: "top", trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: other } }, enabled: false });
    const w = (await api("POST", "/automation-rules", { name: "Welcome", trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: welcome } } })).json().rule;
    await api("PATCH", `/automation-rules/${(await api("GET", "/automation-rules")).json().items[0].id}`, { enabled: true });

    const pre = (await api("GET", `/automation-rules/${w.id}/backfill-preview?days=7`)).json();
    expect(pre).toEqual({ count: 2, startsSequence: true, dailyAutomatedCap: 80 });
    const run = (await api("POST", `/automation-rules/${w.id}/backfill`, { days: 7 })).json();
    expect(run.queued).toBe(2);
    expect((await api("POST", `/automation-rules/${w.id}/backfill`, { days: 7 })).json().queued).toBe(0);
    await automationIdle(db);
    await drainAutomation(db);
    const seqs = (await db.prepare("SELECT sequence_id FROM sequence_enrollment").all()) as { sequence_id: string }[];
    expect(seqs.map((s) => s.sequence_id)).toEqual([welcome, welcome]);
    expect((await api("GET", `/automation-rules/${w.id}/backfill-preview`)).json().count).toBe(0);
    expect((await api("GET", `/automation-rules/${w.id}/backfill-preview?days=60`)).json().count).toBe(0); // capped at 30 days

    const rep = (await api("POST", "/automation-rules", { name: "r", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" } })).json().rule;
    expect((await api("GET", `/automation-rules/${rep.id}/backfill-preview`)).statusCode).toBe(400);
  });

  it("stage backfill and the run log filters", async () => {
    const fee = await sequence("Fee reminder");
    await lead("stg_waiting");
    await lead("stg_waiting");
    const r = (await api("POST", "/automation-rules", { name: "w", trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } } })).json().rule;
    expect((await api("GET", `/automation-rules/${r.id}/backfill-preview`)).json().count).toBe(2);
    await api("POST", `/automation-rules/${r.id}/backfill`, {});
    await automationIdle(db);
    await drainAutomation(db);
    const page = (await api("GET", `/automation-runs?ruleId=${r.id}&limit=1`)).json();
    expect(page.items.length).toBe(1);
    expect(page.nextCursor).toBeTruthy();
    const next = (await api("GET", `/automation-runs?ruleId=${r.id}&limit=1&cursor=${page.nextCursor}`)).json();
    expect(next.items.length).toBe(1);
    expect(next.items[0].id).not.toBe(page.items[0].id);
    expect((await api("GET", "/automation-runs?outcome=skipped")).json().items).toEqual([]);
  });

  it("templates are pre-filled from this desk's stages and sequences", async () => {
    const welcome = await sequence("Welcome");
    const t = (await api("GET", "/automation-rules/templates")).json().items;
    expect(t.map((x: any) => x.key)).toEqual(["welcome", "stage_sequence", "no_reply", "replied"]);
    expect(t[0].actions.enroll.sequenceId).toBe(welcome);
    expect(t[3]).toMatchObject({ actions: { moveStageId: "stg_contacted" }, conditions: { stageIds: ["stg_new", "stg_waiting"] }, runLimit: "every_time" });
  });

  it("status: automation tile numbers and the automated backlog warning", async () => {
    let st = (await api("GET", "/status")).json().automation;
    expect(st).toEqual({ activeRules: 0, totalRules: 0, paused: false, actionsLast24h: 0, queuedAutomated: 0, backlogDays: 0, backlogWarning: false });
    const fee = await sequence("Fee reminder");
    for (let i = 0; i < 4; i++) await lead("stg_waiting");
    const r = (await api("POST", "/automation-rules", { name: "w", trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } } })).json().rule;
    await api("POST", `/automation-rules/${r.id}/backfill`, {});
    await automationIdle(db);
    await drainAutomation(db);
    st = (await api("GET", "/status")).json().automation;
    expect(st).toMatchObject({ activeRules: 1, totalRules: 1, actionsLast24h: 4, queuedAutomated: 4, backlogDays: 1, backlogWarning: false });
    await api("PUT", "/desk-policy", { dailyAutomatedCap: 1, automationRulesPaused: true });
    st = (await api("GET", "/status")).json().automation;
    expect(st).toMatchObject({ paused: true, backlogDays: 4, backlogWarning: true });
  });

  it("the sweep prunes run-log rows older than 180 days", async () => {
    const { automationTick } = await import("../src/automation.js");
    const r = (await api("POST", "/automation-rules", { name: "r", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" } })).json().rule;
    const id = await lead();
    const now = Date.now();
    await db.prepare("INSERT INTO automation_run (id, rule_id, lead_id, event_id, outcome, skip_reason, detail_json, created_at) VALUES ('arn_old', ?, ?, 'aev_x', 'applied', NULL, NULL, ?)").run(r.id, id, now - 181 * 86400_000);
    await db.prepare("INSERT INTO automation_run (id, rule_id, lead_id, event_id, outcome, skip_reason, detail_json, created_at) VALUES ('arn_new', ?, ?, 'aev_y', 'applied', NULL, NULL, ?)").run(r.id, id, now - 10 * 86400_000);
    await automationTick(db, now);
    const left = (await db.prepare("SELECT id FROM automation_run ORDER BY id").all()) as { id: string }[];
    expect(left.map((x) => x.id)).toEqual(["arn_new"]);
  });

  it("sequences take a no-reply wait on create and edit (1-720 hours)", async () => {
    const c = await api("POST", "/sequences", { name: "Demo", noReplyWaitHours: 6 });
    expect(c.json().noReplyWaitHours).toBe(6);
    expect((await api("GET", `/sequences/${c.json().id}`)).json().noReplyWaitHours).toBe(6);
    expect((await api("POST", "/sequences", { name: "x", noReplyWaitHours: 0 })).statusCode).toBe(400);
    expect((await api("POST", "/sequences", { name: "x" })).json().noReplyWaitHours).toBe(48);
    const p = await api("PATCH", `/sequences/${c.json().id}`, { noReplyWaitHours: 72 });
    expect(p.json().noReplyWaitHours).toBe(72);
    expect((await api("PATCH", `/sequences/${c.json().id}`, { noReplyWaitHours: 721 })).statusCode).toBe(400);
  });
});
