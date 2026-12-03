import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import {
  automationIdle,
  closeDueNoReplyWaits,
  drainAutomation,
  planActions,
  WELCOME_CLAIM_PRIORITY,
  type AutomationEvent,
  type AutomationRule,
  type LeadSnapshot,
} from "../src/automation.js";
import { cycleCheck, insertRule, parseRuleBody, type RuleDraft } from "../src/automationRules.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// Automation rules engine (docs/grok-bug-fixing/AUTOMATION.md), stage 1.

const rule = (over: Partial<AutomationRule>): AutomationRule => ({
  id: "rul_1", name: "r", enabled: true, position: 0, triggerType: "lead_created", triggerStageId: null, triggerSequenceId: null,
  conditions: {}, moveStageId: null, enrollSequenceId: "seq_w", ifEnrolled: "skip", runLimit: "once_per_lead",
  disabledReason: null, createdAt: 0, updatedAt: 0, ...over,
});
const lead = (over: Partial<LeadSnapshot> = {}): LeadSnapshot => ({
  id: "led_1", stageId: "stg_new", source: null, createdVia: "inbound", doNotMessage: false, automationPaused: false,
  archived: false, possibleDuplicate: false, hasPrimaryPhone: true, activeEnrollment: null, ...over,
});
const ev = (over: Partial<AutomationEvent> = {}): AutomationEvent => ({
  id: "aev_1", type: "lead_created", lead_id: "led_1", stage_id: null, sequence_id: null, enrollment_id: null,
  origin: "inbound", caused_by_rule_id: null, depth: 0, ...over,
});
const ctx = (over: Partial<Parameters<typeof planActions>[3]> = {}) => ({
  globalPaused: false, appliedRuleIds: new Set<string>(), usableSequenceIds: new Set(["seq_w", "seq_f", "seq_d"]), ...over,
});

describe("planActions (pure)", () => {
  it("new lead from WhatsApp matches; import does not unless createdVia includes it", () => {
    const r = rule({ conditions: { createdVia: ["inbound", "manual"] } });
    const p = planActions(ev(), lead(), [r], ctx());
    expect(p).toMatchObject({ outcome: "applied", enroll: { sequenceId: "seq_w", claimPriority: WELCOME_CLAIM_PRIORITY } });
    expect(planActions(ev({ origin: "import" }), lead({ createdVia: "import" }), [r], ctx())).toEqual({ outcome: "no_match" });
  });

  it("stage_entered fires only for its stage; stage condition stops Won -> Contacted", () => {
    const r = rule({ triggerType: "stage_entered", triggerStageId: "stg_x", enrollSequenceId: "seq_f" });
    expect(planActions(ev({ type: "stage_entered", stage_id: "stg_y" }), lead(), [r], ctx()).outcome).toBe("no_match");
    expect(planActions(ev({ type: "stage_entered", stage_id: "stg_x" }), lead(), [r], ctx()).outcome).toBe("applied");
    const replied = rule({ triggerType: "lead_replied", enrollSequenceId: null, moveStageId: "stg_contacted", conditions: { stageIds: ["stg_new", "stg_waiting"] } });
    expect(planActions(ev({ type: "lead_replied" }), lead({ stageId: "stg_won" }), [replied], ctx()).outcome).toBe("no_match");
  });

  it("first match wins", () => {
    const a = rule({ id: "rul_a", position: 0, enrollSequenceId: "seq_w" });
    const b = rule({ id: "rul_b", position: 1, enrollSequenceId: "seq_f" });
    expect(planActions(ev(), lead(), [a, b], ctx())).toMatchObject({ ruleId: "rul_a" });
  });

  it("once per lead, every time, pause, depth, archive", () => {
    expect(planActions(ev(), lead(), [rule({})], ctx({ appliedRuleIds: new Set(["rul_1"]) }))).toMatchObject({ outcome: "skipped", reason: "already_ran" });
    expect(planActions(ev(), lead(), [rule({ runLimit: "every_time" })], ctx({ appliedRuleIds: new Set(["rul_1"]) })).outcome).toBe("applied");
    expect(planActions(ev(), lead(), [rule({})], ctx({ globalPaused: true }))).toMatchObject({ reason: "paused" });
    expect(planActions(ev({ depth: 4 }), lead(), [rule({})], ctx())).toMatchObject({ reason: "depth_limit" });
    expect(planActions(ev(), lead({ archived: true }), [rule({})], ctx())).toMatchObject({ reason: "archived" });
  });

  it("DND / paused / duplicate / no phone skip the enroll but keep the move", () => {
    const r = rule({ triggerType: "lead_replied", moveStageId: "stg_contacted" });
    for (const [l, reason] of [
      [lead({ doNotMessage: true }), "do_not_message"],
      [lead({ automationPaused: true }), "automation_paused"],
      [lead({ possibleDuplicate: true }), "possible_duplicate"],
      [lead({ hasPrimaryPhone: false }), "no_phone"],
    ] as const) {
      expect(planActions(ev({ type: "lead_replied" }), l, [r], ctx())).toMatchObject({ outcome: "applied", moveStageId: "stg_contacted", enrollSkipped: reason });
      expect(planActions(ev(), l, [rule({})], ctx())).toMatchObject({ outcome: "skipped", reason });
    }
  });

  it("active enrollment: leave it, replace it, or supersede a finished-and-waiting one", () => {
    const running = lead({ activeEnrollment: { id: "enr_1", sequenceId: "seq_d", waiting: false } });
    expect(planActions(ev(), running, [rule({})], ctx())).toMatchObject({ reason: "already_enrolled" });
    expect(planActions(ev(), running, [rule({ ifEnrolled: "replace" })], ctx())).toMatchObject({ outcome: "applied", enroll: { replace: true } });
    const waiting = lead({ activeEnrollment: { id: "enr_1", sequenceId: "seq_d", waiting: true } });
    expect(planActions(ev(), waiting, [rule({})], ctx())).toMatchObject({ outcome: "applied", enroll: { replace: false, supersedeWaiting: true } });
  });

  it("unusable sequence and nothing-to-do", () => {
    expect(planActions(ev(), lead(), [rule({ enrollSequenceId: "seq_off" })], ctx())).toMatchObject({ reason: "sequence_unavailable" });
    expect(planActions(ev({ type: "lead_replied" }), lead({ stageId: "stg_contacted" }), [rule({ triggerType: "lead_replied", enrollSequenceId: null, moveStageId: "stg_contacted" })], ctx()))
      .toMatchObject({ reason: "already_in_stage" });
  });

  it("only the first step of a new-lead sequence jumps the queue", () => {
    const r = rule({ triggerType: "stage_entered", triggerStageId: "stg_x" });
    expect(planActions(ev({ type: "stage_entered", stage_id: "stg_x" }), lead(), [r], ctx())).toMatchObject({ enroll: { claimPriority: null } });
  });
});

describe("rule validation (pure parts)", () => {
  const draft = (over: Partial<RuleDraft>): RuleDraft => ({
    name: "d", enabled: true, triggerType: "stage_entered", triggerStageId: "stg_a", triggerSequenceId: null, conditions: {},
    moveStageId: null, enrollSequenceId: "seq_q", ifEnrolled: "skip", runLimit: "every_time", ...over,
  });

  it("parses API bodies and rejects bad ones", () => {
    const ok = parseRuleBody({ name: "x", trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" } });
    expect(ok).toMatchObject({ ok: true, draft: { runLimit: "once_per_lead", triggerType: "lead_replied" } });
    expect(parseRuleBody({ name: "x", trigger: { type: "stage_entered" }, actions: { moveStageId: "s" } })).toMatchObject({ ok: false });
    expect(parseRuleBody({ name: "x", trigger: { type: "lead_replied" }, actions: {} })).toMatchObject({ ok: false });
    expect(parseRuleBody({ name: "x", trigger: { type: "lead_replied" }, actions: { moveStageId: "s" }, conditions: { tag: [] } })).toMatchObject({ ok: false });
    expect(parseRuleBody({ name: "x", trigger: { type: "lead_created" }, actions: { moveStageId: "s" }, conditions: { createdVia: ["api"] } })).toMatchObject({ ok: false });
  });

  it("loops: all every-time is an error, mixed is a warning, none is fine", () => {
    const back = { id: "rul_b", name: "b", enabled: true, position: 0, triggerType: "sequence_finished_no_reply", triggerStageId: null,
      triggerSequenceId: "seq_q", conditions: {}, moveStageId: "stg_a", enrollSequenceId: null, ifEnrolled: "skip",
      disabledReason: null, createdAt: 0, updatedAt: 0 } as const;
    expect(cycleCheck(draft({}), [{ ...back, runLimit: "every_time" }], ["seq_q"])).toBe("error");
    expect(cycleCheck(draft({}), [{ ...back, runLimit: "once_per_lead" }], ["seq_q"])).toBe("warning");
    expect(cycleCheck(draft({}), [{ ...back, runLimit: "every_time", moveStageId: "stg_b" }], ["seq_q"])).toBe("none");
    // "any sequence" no-reply rule closes the loop too
    expect(cycleCheck(draft({}), [{ ...back, triggerSequenceId: null, runLimit: "every_time" }], ["seq_q", "seq_z"])).toBe("error");
  });
});

describe("automation engine (API + queue)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-automation-123456";
  const deviceId = "dev_01J000000000000000000AUT1";
  const H = 3600_000;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "US" });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare(
      "INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'Device 1', ?, ?, ?, 1)"
    ).run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });

  afterEach(async () => {
    await automationIdle(db);
    await app.close();
  });

  const settle = async () => {
    await automationIdle(db);
    await drainAutomation(db);
  };

  async function sequence(name: string, steps = [{ delaySeconds: 0, body: `${name} step 1` }]) {
    const seq = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name } })).json();
    expect((await app.inject({ method: "PUT", url: `/api/v1/sequences/${seq.id}/steps`, headers, payload: { steps } })).statusCode).toBe(200);
    return seq.id as string;
  }
  let phoneN = 0;
  async function newLead(stageId = "stg_new", name = "Parent") {
    phoneN++;
    const phone = `+1212555${String(1000 + phoneN)}`;
    const r = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: `${name} ${phoneN}`, phoneE164: phone, stageId } });
    expect(r.statusCode).toBe(201);
    return { id: r.json().id as string, phone: phone.slice(1) };
  }
  async function enroll(seqId: string, leadId: string, key = `k-${Math.random()}`) {
    return app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": key }, payload: { leadId } });
  }
  async function sendNext(now = Date.now()) {
    const claim = await claimNext(db, deviceId, now);
    expect(claim.item, JSON.stringify(claim)).toBeTruthy();
    const row = (await db.prepare("SELECT to_e164 FROM outbound_queue WHERE id = ?").get(claim.item!.outboundId)) as { to_e164: string };
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${claim.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: claim.item!.claimToken, toJid: `${row.to_e164.slice(1)}@c.us`, waMessageId: `true_${Math.random()}` },
    });
    expect(ack.statusCode).toBe(200);
    return claim.item!;
  }
  let msgN = 0;
  function inbound(phone: string, body = "hello", over: Record<string, unknown> = {}) {
    msgN++;
    return app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: `false_${phone}@c.us_${msgN}_${Math.random().toString(36).slice(2)}`,
        chatJid: `${phone}@c.us`, senderJid: `${phone}@c.us`, senderLid: null, senderPhoneUser: phone, fromMe: false, body,
        waTimestamp: new Date(Date.now() + msgN).toISOString(), chatKind: "direct", fromJid: `${phone}@c.us`, toJid: "operator@c.us", ...over,
      },
    });
  }
  const mkRule = (body: Record<string, unknown>) => {
    const p = parseRuleBody({ name: "rule", ...body });
    if (!p.ok) throw new Error(p.error);
    return insertRule(db, p.draft);
  };
  const enrollmentOf = async (leadId: string) =>
    (await db.prepare("SELECT * FROM sequence_enrollment WHERE lead_id = ? ORDER BY started_at DESC, id DESC").all(leadId)) as any[];
  const count = async (sql: string, ...a: unknown[]) => Number(((await db.prepare(sql).get(...a)) as { n: number }).n);

  it("zero rules: nothing is written and the last step completes at once (engine invisible)", async () => {
    const seq = await sequence("Demo");
    const l = await newLead();
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${l.id}`, headers, payload: { stageId: "stg_contacted" } });
    await inbound("12125559999", "hi");
    expect((await enroll(seq, l.id)).statusCode).toBe(201);
    await sendNext();
    await settle();
    expect(await count("SELECT COUNT(*) AS n FROM automation_event")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM automation_run")).toBe(0);
    const [e] = await enrollmentOf(l.id);
    expect(e).toMatchObject({ status: "completed", no_reply_due_at: null });
    expect(e.last_step_sent_at).toBeTruthy();
    // ack now moves last_outbound_at (fix: before, only a fromMe echo did)
    const row = (await db.prepare("SELECT last_outbound_at FROM lead WHERE id = ?").get(l.id)) as { last_outbound_at: number };
    expect(row.last_outbound_at).toBeGreaterThan(Date.now() - 60_000);
  });

  it("Welcome: a new WhatsApp enquiry is enrolled, its first step jumps older drip, still counts as automated", async () => {
    const welcome = await sequence("Welcome", [{ delaySeconds: 0, body: "Welcome!" }, { delaySeconds: 3600, body: "Day 2" }]);
    const drip = await sequence("Drip");
    const old = await newLead();
    expect((await enroll(drip, old.id)).statusCode).toBe(201);
    await db.prepare("UPDATE outbound_queue SET due_at = due_at - 3600000").run(); // older drip, due earlier
    await mkRule({ trigger: { type: "lead_created" }, conditions: { createdVia: ["inbound", "manual"] }, actions: { enroll: { sequenceId: welcome } } });

    const r = await inbound("12125550777", "fees for class 10?", { contactName: "Sunita" });
    await settle();
    const leadId = r.json().leadId as string;
    const [e] = await enrollmentOf(leadId);
    expect(e).toMatchObject({ sequence_id: welcome, status: "active" });
    expect(e.source_rule_id).toBeTruthy();
    const q = (await db.prepare("SELECT kind, claim_priority FROM outbound_queue WHERE enrollment_id = ?").get(e.id)) as any;
    expect(q).toEqual({ kind: "sequence", claim_priority: WELCOME_CLAIM_PRIORITY });

    const first = await sendNext();
    expect(first.body).toBe("Welcome!");
    const counter = (await db.prepare("SELECT automated_count FROM daily_counter").get()) as { automated_count: number };
    expect(counter.automated_count).toBe(1);
    // step 2 is ordinary drip priority
    const step2 = (await db.prepare("SELECT claim_priority FROM outbound_queue WHERE enrollment_id = ? AND status = 'queued'").get(e.id)) as any;
    expect(step2.claim_priority).toBeNull();
  });

  it("Welcome held by the daily cap rolls to tomorrow, never cancelled", async () => {
    const welcome = await sequence("Welcome");
    await mkRule({ trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: welcome } } });
    await db.prepare("UPDATE desk_policy SET daily_automated_cap = 0").run();
    const r = await inbound("12125550778", "hi");
    await settle();
    const claim = await claimNext(db, deviceId, Date.now());
    expect(claim.item).toBeNull();
    const row = (await db.prepare("SELECT status, due_at FROM outbound_queue WHERE lead_id = ?").get(r.json().leadId)) as any;
    expect(row.status).toBe("queued");
    expect(row.due_at).toBeGreaterThan(Date.now());
  });

  it("imports are left alone unless runNewLeadRules is ticked and the rule allows imports", async () => {
    const welcome = await sequence("Welcome");
    await mkRule({ trigger: { type: "lead_created" }, conditions: { createdVia: ["inbound", "manual"] }, actions: { enroll: { sequenceId: welcome } } });
    await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { rows: [{ name: "A", phone: "+12125550801" }] } });
    await app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload: { rows: [{ name: "B", phone: "+12125550802" }], runNewLeadRules: true } });
    await settle();
    expect(await count("SELECT COUNT(*) AS n FROM automation_event")).toBe(1); // only the ticked import
    expect(await count("SELECT COUNT(*) AS n FROM sequence_enrollment")).toBe(0); // and the rule excludes imports
    expect(await count("SELECT COUNT(*) AS n FROM lead WHERE created_via = 'import'")).toBe(2);
  });

  it("stage entered: Demo Attended replaces the running sequence; Move only runs nothing", async () => {
    const demo = await sequence("Demo invite", [{ delaySeconds: 0, body: "come" }, { delaySeconds: 3600, body: "again" }]);
    const fee = await sequence("Fee reminder");
    await db.prepare("INSERT INTO stage (id, pipeline_id, name, position) VALUES ('stg_demo', 'pip_leads', 'Demo Attended', 5)").run();
    await mkRule({ trigger: { type: "stage_entered", stageId: "stg_demo" }, actions: { enroll: { sequenceId: fee, ifEnrolled: "replace" } } });
    const a = await newLead();
    const b = await newLead();
    await enroll(demo, a.id);
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${a.id}`, headers, payload: { stageId: "stg_demo" } });
    await settle();
    const [now, before] = await enrollmentOf(a.id);
    expect(now).toMatchObject({ sequence_id: fee, status: "active" });
    expect(before).toMatchObject({ sequence_id: demo, status: "stopped", stop_reason: "replaced" });
    expect(await count("SELECT COUNT(*) AS n FROM outbound_queue WHERE enrollment_id = ? AND status = 'queued'", before.id)).toBe(0);

    await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { ids: [b.id], action: "patch", patch: { stageId: "stg_demo" }, runAutomations: false } });
    await settle();
    expect(await enrollmentOf(b.id)).toEqual([]);
  });

  it("bulk move of 600 leads (two chunks) enrolls all 600", async () => {
    const fee = await sequence("Fee reminder");
    await mkRule({ trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } } });
    const now = Date.now();
    await db.transaction(async () => {
      for (let i = 0; i < 600; i++) {
        await db.prepare("INSERT INTO lead (id, display_name, notes, stage_id, created_at, updated_at) VALUES (?, ?, '', 'stg_new', ?, ?)").run(`led_b${i}`, `B${i}`, now, now);
        await db.prepare("INSERT INTO phone_identity (id, lead_id, e164, is_primary, created_at) VALUES (?, ?, ?, 1, ?)").run(`phn_b${i}`, `led_b${i}`, `+1313555${String(i).padStart(4, "0")}`, now);
      }
    });
    const r = await app.inject({ method: "POST", url: "/api/v1/leads/bulk", headers, payload: { filter: { stageId: "stg_new" }, action: "patch", patch: { stageId: "stg_waiting" } } });
    expect(r.json().changed).toBe(600);
    await settle();
    expect(await count("SELECT COUNT(*) AS n FROM sequence_enrollment WHERE sequence_id = ? AND status = 'active'", fee)).toBe(600);
    expect(await count("SELECT COUNT(*) AS n FROM automation_run WHERE outcome = 'applied'")).toBe(600);
  });

  it("no reply: the last step waits, then the lead moves to Waiting and starts Fee reminder", async () => {
    const demo = await sequence("Demo invite");
    const fee = await sequence("Fee reminder");
    await app.inject({ method: "PATCH", url: `/api/v1/sequences/${demo}`, headers, payload: { noReplyWaitHours: 48 } });
    await mkRule({
      trigger: { type: "sequence_finished_no_reply", sequenceId: demo },
      conditions: { stageIds: ["stg_new", "stg_contacted", "stg_waiting"] },
      actions: { moveStageId: "stg_waiting", enroll: { sequenceId: fee } },
    });
    const l = await newLead();
    await enroll(demo, l.id);
    const sentAt = Date.now();
    await sendNext(sentAt);
    let [e] = await enrollmentOf(l.id);
    expect(e.status).toBe("active"); // stays active through the wait
    expect(e.no_reply_due_at).toBeGreaterThanOrEqual(sentAt + 48 * H - 5000);
    // The API shows the wait so the screens can say "All sent · waiting for reply".
    const listed = (await app.inject({ method: "GET", url: `/api/v1/enrollments?leadId=${l.id}`, headers })).json().items[0];
    expect(listed).toMatchObject({ status: "active", waitingForReplyUntil: new Date(e.no_reply_due_at).toISOString() });

    expect(await closeDueNoReplyWaits(db, sentAt + 47 * H)).toBe(0);
    expect(await closeDueNoReplyWaits(db, sentAt + 49 * H)).toBe(1);
    await drainAutomation(db, sentAt + 49 * H);
    const enrs = await enrollmentOf(l.id);
    expect(enrs.find((x) => x.sequence_id === demo)).toMatchObject({ status: "completed", stop_reason: "no_reply" });
    expect(enrs.find((x) => x.sequence_id === fee)).toMatchObject({ status: "active" });
    const row = (await db.prepare("SELECT stage_id FROM lead WHERE id = ?").get(l.id)) as { stage_id: string };
    expect(row.stage_id).toBe("stg_waiting");
  });

  it("a reply during the wait closes it as replied; no no-reply event; replied -> Contacted once", async () => {
    const demo = await sequence("Demo invite");
    await mkRule({ trigger: { type: "sequence_finished_no_reply", sequenceId: demo }, actions: { moveStageId: "stg_waiting" } });
    await mkRule({ trigger: { type: "lead_replied" }, conditions: { stageIds: ["stg_new", "stg_waiting"] }, actions: { moveStageId: "stg_contacted" }, runLimit: "every_time" });
    const l = await newLead();
    await enroll(demo, l.id);
    await sendNext();
    await inbound(l.phone, "yes interested");
    await inbound(l.phone, "what time?");
    await inbound(l.phone, "ok");
    await settle();
    const [e] = await enrollmentOf(l.id);
    expect(["completed", "stopped"]).toContain(e.status);
    expect(e.stop_reason).toBe("replied");
    expect(e.replied_at === null || typeof e.replied_at === "number").toBe(true);
    expect(await closeDueNoReplyWaits(db, Date.now() + 100 * H)).toBe(0);
    const row = (await db.prepare("SELECT stage_id FROM lead WHERE id = ?").get(l.id)) as { stage_id: string };
    expect(row.stage_id).toBe("stg_contacted");
    expect(await count("SELECT COUNT(*) AS n FROM automation_event WHERE type = 'lead_replied'")).toBe(1);
  });

  it("a fast reply whose WhatsApp time (whole seconds) is just before our ack still counts; an old one doesn't", async () => {
    await mkRule({ trigger: { type: "lead_replied" }, conditions: { stageIds: ["stg_new"] }, actions: { moveStageId: "stg_contacted" }, runLimit: "every_time" });
    const a = await newLead();
    const b = await newLead();
    for (const l of [a, b]) {
      await app.inject({ method: "POST", url: `/api/v1/leads/${l.id}/send`, headers: { ...headers, "Idempotency-Key": `k-${l.id}` }, payload: { body: "hi" } });
      await sendNext();
    }
    const outA = ((await db.prepare("SELECT last_outbound_at AS t FROM lead WHERE id = ?").get(a.id)) as { t: number }).t;
    expect(outA).toBeGreaterThan(0);
    // e2e finding: WhatsApp said 12:00:05 for a reply our server acked the send for at 12:00:05.700
    await inbound(a.phone, "yes!", { waTimestamp: new Date(Math.floor(outA / 1000) * 1000 - 1000).toISOString() });
    // a message from 10 minutes before our send, arriving late (offline catch-up), is not a reply
    await inbound(b.phone, "old message", { waTimestamp: new Date(outA - 10 * 60_000).toISOString() });
    await settle();
    const stage = async (id: string) => ((await db.prepare("SELECT stage_id FROM lead WHERE id = ?").get(id)) as { stage_id: string }).stage_id;
    expect(await stage(a.id)).toBe("stg_contacted");
    expect(await stage(b.id)).toBe("stg_new");
  });

  it("with reply-stops-drip off, a reply still marks replied_at and closes a waiting enrollment", async () => {
    await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { stopSequenceOnReply: false } });
    const demo = await sequence("Demo invite");
    await mkRule({ trigger: { type: "sequence_finished_no_reply", sequenceId: demo }, actions: { moveStageId: "stg_waiting" } });
    const l = await newLead();
    await enroll(demo, l.id);
    await sendNext();
    await inbound(l.phone, "thanks");
    const [e] = await enrollmentOf(l.id);
    expect(e).toMatchObject({ status: "completed", stop_reason: "replied", no_reply_due_at: null });
    expect(e.replied_at).toBeTruthy();
  });

  it("the message that creates a lead is not a reply", async () => {
    await mkRule({ trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" } });
    await inbound("12125550990", "hi");
    await inbound("12125550990", "hello?");
    await settle();
    expect(await count("SELECT COUNT(*) AS n FROM automation_event")).toBe(0);
  });

  it("a manual enroll during the wait supersedes the waiting enrollment", async () => {
    const demo = await sequence("Demo invite");
    const other = await sequence("Other");
    await mkRule({ trigger: { type: "sequence_finished_no_reply", sequenceId: demo }, actions: { moveStageId: "stg_waiting" } });
    const l = await newLead();
    await enroll(demo, l.id);
    await sendNext();
    const r = await enroll(other, l.id);
    expect(r.statusCode).toBe(201);
    const enrs = await enrollmentOf(l.id);
    expect(enrs.find((x) => x.sequence_id === demo)).toMatchObject({ status: "stopped", stop_reason: "superseded" });
    expect(await closeDueNoReplyWaits(db, Date.now() + 100 * H)).toBe(0);
    // a running (not finished) sequence still blocks a manual enroll
    expect((await enroll(demo, l.id)).statusCode).toBe(409);
  });

  it("STOP'd lead is moved but never enrolled; once per lead; global pause", async () => {
    const fee = await sequence("Fee reminder");
    await mkRule({ trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } } });
    const l = await newLead();
    await inbound(l.phone, "STOP");
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${l.id}`, headers, payload: { stageId: "stg_waiting" } });
    await settle();
    expect(await enrollmentOf(l.id)).toEqual([]);
    expect(await db.prepare("SELECT skip_reason FROM automation_run WHERE lead_id = ?").get(l.id)).toEqual({ skip_reason: "do_not_message" });

    const m = await newLead();
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${m.id}`, headers, payload: { stageId: "stg_waiting" } });
    await settle();
    await app.inject({ method: "POST", url: `/api/v1/enrollments/${(await enrollmentOf(m.id))[0].id}/cancel`, headers });
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${m.id}`, headers, payload: { stageId: "stg_new" } });
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${m.id}`, headers, payload: { stageId: "stg_waiting" } });
    await settle();
    const runs = (await db.prepare("SELECT outcome, skip_reason FROM automation_run WHERE lead_id = ? ORDER BY rowid").all(m.id)) as any[];
    expect(runs.map((r) => r.skip_reason ?? r.outcome)).toEqual(["applied", "already_ran"]);

    const p = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { automationRulesPaused: true } });
    expect(p.json().automationRulesPaused).toBe(true);
    const n = await newLead();
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${n.id}`, headers, payload: { stageId: "stg_waiting" } });
    await settle();
    expect(await db.prepare("SELECT skip_reason FROM automation_run WHERE lead_id = ?").get(n.id)).toEqual({ skip_reason: "paused" });
  });

  it("rule move chains stop at depth 3", async () => {
    await db.prepare("INSERT INTO stage (id, pipeline_id, name, position) VALUES ('stg_a', 'pip_leads', 'A', 5), ('stg_b', 'pip_leads', 'B', 6)").run();
    // contacted -> waiting -> a -> b -> contacted ... (every time)
    const chain: [string, string][] = [["stg_contacted", "stg_waiting"], ["stg_waiting", "stg_a"], ["stg_a", "stg_b"], ["stg_b", "stg_contacted"]];
    for (const [from, to] of chain) await mkRule({ trigger: { type: "stage_entered", stageId: from }, actions: { moveStageId: to }, runLimit: "every_time" });
    const l = await newLead();
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${l.id}`, headers, payload: { stageId: "stg_contacted" } });
    await settle();
    const runs = (await db.prepare("SELECT outcome, skip_reason FROM automation_run WHERE lead_id = ? ORDER BY created_at, id").all(l.id)) as any[];
    expect(runs.filter((r) => r.outcome === "applied").length).toBe(4);
    expect(runs.filter((r) => r.skip_reason === "depth_limit").length).toBe(1);
    expect(runs.length).toBe(5);
  });

  it("possible duplicate: Welcome is skipped; 'not the same person' runs it again", async () => {
    const welcome = await sequence("Welcome");
    await mkRule({ trigger: { type: "lead_created" }, actions: { enroll: { sequenceId: welcome } } });
    const r = await inbound("12125550881", "hi");
    const leadId = r.json().leadId as string;
    await automationIdle(db);
    // simulate N3 flag before the drain picks it up
    await db.prepare("DELETE FROM sequence_enrollment").run().catch(() => {});
    await db.prepare("DELETE FROM outbound_queue").run();
    await db.prepare("DELETE FROM automation_run").run();
    await db.prepare("UPDATE automation_event SET status = 'pending'").run();
    await db.prepare("UPDATE lead SET possible_duplicate_of = 'led_other' WHERE id = ?").run(leadId);
    await settle();
    expect(await db.prepare("SELECT skip_reason FROM automation_run WHERE lead_id = ?").get(leadId)).toEqual({ skip_reason: "possible_duplicate" });
    expect((await app.inject({ method: "POST", url: `/api/v1/leads/${leadId}/dismiss-duplicate`, headers })).statusCode).toBe(204);
    await settle();
    expect((await enrollmentOf(leadId))[0]).toMatchObject({ sequence_id: welcome, status: "active" });
  });

  it("turning a sequence off turns its rules off with a reason", async () => {
    const fee = await sequence("Fee reminder");
    const rl = await mkRule({ trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { enroll: { sequenceId: fee } } });
    await app.inject({ method: "PATCH", url: `/api/v1/sequences/${fee}`, headers, payload: { enabled: false } });
    expect(await db.prepare("SELECT enabled, disabled_reason FROM automation_rule WHERE id = ?").get(rl.id)).toEqual({ enabled: 0, disabled_reason: "sequence_disabled" });
    expect((await app.inject({ method: "PATCH", url: `/api/v1/sequences/${fee}`, headers, payload: { noReplyWaitHours: 0 } })).statusCode).toBe(400);
  });

  it("an event that keeps failing is marked failed after 5 attempts", async () => {
    await mkRule({ trigger: { type: "lead_replied" }, actions: { moveStageId: "stg_contacted" } });
    await db.prepare("UPDATE automation_rule SET move_stage_id = 'stg_gone'").run();
    const l = await newLead();
    await db.prepare(
      "INSERT INTO automation_event (id, type, lead_id, origin, depth, status, created_at) VALUES ('aev_x', 'lead_replied', ?, 'inbound', 0, 'pending', ?)"
    ).run(l.id, Date.now());
    for (let i = 0; i < 6; i++) await drainAutomation(db);
    expect(await db.prepare("SELECT status, attempts FROM automation_event WHERE id = 'aev_x'").get()).toMatchObject({ status: "failed", attempts: 5 });
  });

  it("merge keeps 'once per lead' for the surviving lead", async () => {
    const welcome = await sequence("Welcome");
    const rl = await mkRule({ trigger: { type: "stage_entered", stageId: "stg_waiting" }, actions: { moveStageId: "stg_contacted" } });
    void welcome;
    const a = await newLead();
    const b = await newLead();
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${b.id}`, headers, payload: { stageId: "stg_waiting" } });
    await settle();
    const m = await app.inject({ method: "POST", url: `/api/v1/leads/${a.id}/merge`, headers, payload: { otherLeadId: b.id } });
    expect(m.statusCode, m.body).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM automation_run WHERE lead_id = ? AND rule_id = ?", a.id, rl.id)).toBe(1);
  });

  it("the no-reply sweep uses its partial index (Turso read budget)", async () => {
    const plan = (await db
      .prepare("EXPLAIN QUERY PLAN SELECT id, lead_id, sequence_id FROM sequence_enrollment WHERE no_reply_due_at IS NOT NULL AND status = 'active' AND no_reply_due_at <= ? ORDER BY no_reply_due_at ASC LIMIT 200")
      .all(Date.now())) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" ")).toContain("sequence_enrollment_no_reply_due");
  });
});
