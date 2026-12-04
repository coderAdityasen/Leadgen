import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { clockFor, followUpCondition, parseFollowUpAt, parseFollowUpNote, parseFollowUpScope } from "../src/followUp.js";
import { parseBoardFilter } from "../src/crm.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// 2026-12-04 complaint (used-car dealership): "call me after the 7th" lived only in notes; no
// reminder, no list of who to call today, nothing overdue. Follow-up date + note on each lead.

const H = 3600_000;

describe("follow-up helpers", () => {
  const now = Date.parse("2026-12-04T10:00:00+05:30");

  it("parses followUpAt: ISO with offset, epoch ms, null clears, date-only and junk refused", () => {
    expect(parseFollowUpAt(undefined, now)).toEqual({ ok: true, value: undefined });
    expect(parseFollowUpAt(null, now)).toEqual({ ok: true, value: null });
    expect(parseFollowUpAt("", now)).toEqual({ ok: true, value: null });
    expect(parseFollowUpAt("2026-12-07T11:00:00+05:30", now)).toEqual({ ok: true, value: Date.parse("2026-12-07T05:30:00Z") });
    expect(parseFollowUpAt(now + H, now)).toEqual({ ok: true, value: now + H });
    expect(parseFollowUpAt("2026-12-07", now).ok).toBe(false);
    expect(parseFollowUpAt("next monday", now).ok).toBe(false);
    expect(parseFollowUpAt(true, now).ok).toBe(false);
    expect(parseFollowUpAt("2026-13-45T99:00:00Z", now).ok).toBe(false);
    expect(parseFollowUpAt(now + 6 * 365 * 24 * H, now).ok).toBe(false);
    expect(parseFollowUpAt(now - 2 * 365 * 24 * H, now).ok).toBe(false);
    // Overdue by a day is fine (imported backlog, or set while on the phone).
    expect(parseFollowUpAt(now - 24 * H, now).ok).toBe(true);
  });

  it("parses the note and the scope", () => {
    expect(parseFollowUpNote("  test   drive\nSunday ")).toEqual({ ok: true, value: "test drive Sunday" });
    expect(parseFollowUpNote("   ")).toEqual({ ok: true, value: null });
    expect(parseFollowUpNote("x".repeat(501)).ok).toBe(false);
    expect(parseFollowUpNote(5).ok).toBe(false);
    expect(parseFollowUpScope("due")).toBe("due");
    expect(parseFollowUpScope("tomorrow")).toBeUndefined();
    expect(parseBoardFilter({ followUp: "overdue" }).followUp).toBe("overdue");
    expect(parseBoardFilter({ followUp: "bogus" }).followUp).toBeUndefined();
  });

  it("'today' ends at midnight in the desk timezone, not UTC", () => {
    // 23:30 IST on 4 Dec is still 18:00 UTC; today must end at 00:00 IST on 5 Dec.
    const late = Date.parse("2026-12-04T23:30:00+05:30");
    expect(clockFor(late, "Asia/Kolkata").dayEnd).toBe(Date.parse("2026-12-05T00:00:00+05:30"));
    expect(clockFor(now, "UTC").dayEnd).toBe(Date.parse("2026-12-05T00:00:00Z"));
    const c = clockFor(now, "Asia/Kolkata");
    expect(followUpCondition("due", c).params).toEqual([c.dayEnd]);
    expect(followUpCondition("today", c).params).toEqual([now, c.dayEnd]);
    expect(followUpCondition("none", c).sql).toBe("l.follow_up_at IS NULL");
  });
});

describe("follow-up reminders on leads", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Rehan Motors",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url: `/api/v1${url}`, headers, payload: payload as any });
  const patch = (url: string, payload: unknown) => app.inject({ method: "PATCH", url: `/api/v1${url}`, headers, payload: payload as any });
  const get = async (url: string) => (await app.inject({ method: "GET", url: `/api/v1${url}`, headers })).json();
  const newLead = async (name: string, phone: string, extra: Record<string, unknown> = {}) => {
    const r = await post("/leads", { displayName: name, phoneE164: phone, stageId: stages[0]!.id, ...extra });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  };
  /** A time later today in IST (never past midnight), and the IST clock. */
  const istClock = () => clockFor(Date.now(), "Asia/Kolkata");
  const laterToday = () => {
    const c = istClock();
    return c.now + Math.max(1000, Math.floor((c.dayEnd - c.now) / 2));
  };

  it("sets, shows, reschedules (keeps the note) and clears a follow-up", async () => {
    const id = await newLead("Amit (Creta 2019)", "+919811100001");
    const at = "2026-12-07T11:00:00+05:30";
    const r = await patch(`/leads/${id}`, { followUpAt: at, followUpNote: "After salary on 7th – test drive" });
    expect(r.statusCode).toBe(200);
    let detail = await get(`/leads/${id}`);
    expect(detail.followUpAt).toBe(new Date(at).toISOString());
    expect(detail.followUpNote).toBe("After salary on 7th – test drive");

    const board = await get("/leads/board");
    const card = board.items.find((c: any) => c.id === id);
    expect(card.followUpAt).toBe(new Date(at).toISOString());
    expect(card.followUpNote).toBe("After salary on 7th – test drive");

    // Snooze to the 8th: the note stays.
    expect((await patch(`/leads/${id}`, { followUpAt: "2026-12-08T11:00:00+05:30" })).statusCode).toBe(200);
    detail = await get(`/leads/${id}`);
    expect(detail.followUpAt).toBe(new Date("2026-12-08T11:00:00+05:30").toISOString());
    expect(detail.followUpNote).toBe("After salary on 7th – test drive");

    // Done: clearing the time clears the note.
    expect((await patch(`/leads/${id}`, { followUpAt: null })).statusCode).toBe(200);
    detail = await get(`/leads/${id}`);
    expect(detail.followUpAt).toBeNull();
    expect(detail.followUpNote).toBeNull();
  });

  it("refuses bad input and a note without a time; other edits leave the follow-up alone", async () => {
    const id = await newLead("Sana", "+919811100002");
    expect((await patch(`/leads/${id}`, { followUpAt: "Monday" })).statusCode).toBe(400);
    expect((await patch(`/leads/${id}`, { followUpAt: "2026-12-07" })).statusCode).toBe(400);
    expect((await patch(`/leads/${id}`, { followUpNote: "call" })).statusCode).toBe(400);
    expect((await patch(`/leads/${id}`, { followUpAt: "2026-12-07T11:00:00+05:30", followUpNote: "x".repeat(501) })).statusCode).toBe(400);
    expect((await get(`/leads/${id}`)).followUpAt).toBeNull();

    expect((await patch(`/leads/${id}`, { followUpAt: "2026-12-07T11:00:00+05:30", followUpNote: "loan papers" })).statusCode).toBe(200);
    expect((await patch(`/leads/${id}`, { notes: "Wants white colour", stageId: stages[1]!.id })).statusCode).toBe(200);
    const d = await get(`/leads/${id}`);
    expect(d.followUpNote).toBe("loan papers");
    expect(d.followUpAt).toBe(new Date("2026-12-07T11:00:00+05:30").toISOString());
    // A note change on an existing follow-up is fine without resending the time.
    expect((await patch(`/leads/${id}`, { followUpNote: "loan papers + RC copy" })).statusCode).toBe(200);
    expect((await get(`/leads/${id}`)).followUpNote).toBe("loan papers + RC copy");
  });

  it("POST /leads takes a follow-up straight away (walk-in who said 'call Sunday')", async () => {
    const at = "2026-12-06T10:30:00+05:30";
    const res = await post("/leads", { displayName: "Walk-in Vikas", phoneE164: "+919811100003", followUpAt: at, followUpNote: "Sunday test drive" });
    expect(res.statusCode).toBe(201);
    expect(res.json().followUpAt).toBe(new Date(at).toISOString());
    expect(res.json().followUpNote).toBe("Sunday test drive");
    const bad = await post("/leads", { displayName: "X", phoneE164: "+919811100004", followUpAt: "soon" });
    expect(bad.statusCode).toBe(400);
    expect((await get("/leads/board")).items.some((c: any) => c.displayName === "X")).toBe(false);
  });

  it("board filter and the call list: overdue, later today, upcoming, none; archived excluded", async () => {
    const c = istClock();
    const overdue = await newLead("Overdue Rakesh", "+919811100010");
    const today = await newLead("Today Neha", "+919811100011");
    const upcoming = await newLead("Upcoming Imran", "+919811100012");
    const none = await newLead("No plan Kiran", "+919811100013");
    const archived = await newLead("Archived Old", "+919811100014");
    await patch(`/leads/${overdue}`, { followUpAt: c.now - 26 * H, followUpNote: "promised a call yesterday" });
    await patch(`/leads/${today}`, { followUpAt: laterToday() });
    await patch(`/leads/${upcoming}`, { followUpAt: c.dayEnd + 2 * 24 * H });
    await patch(`/leads/${archived}`, { followUpAt: c.now - H });
    expect((await post(`/leads/${archived}/archive`, {})).statusCode).toBe(200);

    const ids = async (scope: string) => (await get(`/leads/board?followUp=${scope}`)).items.map((x: any) => x.id).sort();
    expect(await ids("due")).toEqual([overdue, today].sort());
    expect(await ids("overdue")).toEqual([overdue]);
    expect(await ids("today")).toEqual([today]);
    expect(await ids("upcoming")).toEqual([upcoming]);
    expect(await ids("set")).toEqual([overdue, today, upcoming].sort());
    expect(await ids("none")).toEqual([none]);
    const due = await get("/leads/board?followUp=due");
    expect(due.stages.find((s: any) => s.id === stages[0]!.id).matching).toBe(2);

    const list = await get("/leads/follow-ups");
    expect(list.scope).toBe("due");
    expect(list.timezone).toBe("Asia/Kolkata");
    expect(list.items.map((x: any) => x.id)).toEqual([overdue, today]); // soonest (overdue) first
    expect(list.counts).toEqual({ overdue: 1, today: 1, upcoming: 1 });
    expect((await get("/leads/follow-ups?scope=upcoming")).items.map((x: any) => x.id)).toEqual([upcoming]);
    const badScope = await app.inject({ method: "GET", url: "/api/v1/leads/follow-ups?scope=none", headers });
    expect(badScope.statusCode).toBe(400);
  });

  it("the call list pages soonest-first without skipping or repeating (300 follow-ups)", async () => {
    const now = Date.now();
    const stage = stages[0]!.id;
    await db.transaction(async () => {
      const ins = db.prepare(`INSERT INTO lead (id, display_name, notes, stage_id, ai_enabled, require_approval, automation_paused, do_not_message, created_at, updated_at, stage_changed_at, follow_up_at)
        VALUES (?, ?, '', ?, 0, 0, 0, 0, ?, ?, ?, ?)`);
      for (let i = 0; i < 300; i++) {
        // Many share a time, so the id tiebreak matters.
        await ins.run(`led_fu${String(i).padStart(4, "0")}`, `Buyer ${i}`, stage, now, now, now, now - H - (i % 7) * 60_000);
      }
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    let lastAt = -Infinity;
    do {
      const page: any = await get(`/leads/follow-ups?scope=overdue&limit=70${cursor ? `&cursor=${cursor}` : ""}`);
      for (const it of page.items) {
        const at = Date.parse(it.followUpAt);
        expect(at).toBeGreaterThanOrEqual(lastAt);
        lastAt = at;
        seen.push(it.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.length).toBe(300);
    expect(new Set(seen).size).toBe(300);
    const plan = await db.prepare("EXPLAIN QUERY PLAN SELECT id FROM lead l WHERE l.archived_at IS NULL AND l.follow_up_at IS NOT NULL AND l.follow_up_at < ? ORDER BY l.follow_up_at ASC, l.id ASC LIMIT 50").all(now) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" ")).toContain("idx_lead_follow_up");
  });

  it("bulk: set one follow-up on every lead matching a filter, then clear the overdue ones", async () => {
    const a = await newLead("Diwali enquiry A", "+919811100020", { tags: ["diwali"] });
    const b = await newLead("Diwali enquiry B", "+919811100021", { tags: ["diwali"] });
    const other = await newLead("Other", "+919811100022");
    const at = "2026-12-10T10:00:00+05:30";
    const r = await post("/leads/bulk", { filter: { tag: "diwali" }, action: "patch", patch: { followUpAt: at, followUpNote: "Year-end offer call" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().changed).toBe(2);
    for (const id of [a, b]) expect((await get(`/leads/${id}`)).followUpNote).toBe("Year-end offer call");
    expect((await get(`/leads/${other}`)).followUpAt).toBeNull();

    const bad = await post("/leads/bulk", { ids: [a], action: "patch", patch: { followUpAt: "tomorrow" } });
    expect(bad.statusCode).toBe(400);

    const clear = await post("/leads/bulk", { filter: { followUp: "set" }, action: "patch", patch: { followUpAt: null } });
    expect(clear.statusCode).toBe(200);
    expect(clear.json().changed).toBe(2);
    expect((await get("/leads/follow-ups?scope=set")).items).toEqual([]);
  });

  it("merging two leads keeps the earlier follow-up", async () => {
    const keep = await newLead("Keep", "+919811100030");
    const other = await newLead("Other", "+919811100031");
    await patch(`/leads/${keep}`, { followUpAt: "2026-12-12T10:00:00+05:30", followUpNote: "later" });
    await patch(`/leads/${other}`, { followUpAt: "2026-12-06T10:00:00+05:30", followUpNote: "sooner: finance approval" });
    const m = await post(`/leads/${keep}/merge`, { otherLeadId: other });
    expect(m.statusCode).toBe(200);
    const d = await get(`/leads/${keep}`);
    expect(d.followUpAt).toBe(new Date("2026-12-06T10:00:00+05:30").toISOString());
    expect(d.followUpNote).toBe("sooner: finance approval");
  });
});
