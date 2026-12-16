import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import {
  dayOffReason,
  dripBlocked,
  dripDayStatus,
  isValidDateKey,
  localWeekday,
  nextDripOpen,
  normalizeClosedDates,
  normalizeClosedWeekdays,
  parseClosedDates,
  parseClosedWeekdays,
} from "../src/dripDays.js";
import { retimeQueuedDrips } from "../src/dripRetime.js";
import { nextOpenAtOrAfter, type DeskPolicy } from "../src/policy.js";
import {
  addHolidayDates,
  dripDayNote,
  holidayLabel,
  removeHolidayDate,
  toggleWeekday,
  upcomingHolidays,
} from "../../web/src/dripDays.js";
import { setupAdmin } from "./helpers.js";

// W1: CA firm (Indore). Sunday is the weekly off, 25 Dec a holiday; drips must not go then.
const TZ = "Asia/Kolkata";
/** IST wall time -> epoch ms */
const ist = (s: string) => new Date(`${s}+05:30`).getTime();

const basePolicy: DeskPolicy = {
  id: 1,
  quiet_hours_enabled: 1,
  quiet_start: "21:00",
  quiet_end: "09:30",
  daily_automated_cap: 80,
  daily_manual_cap: 200,
  min_automated_gap_seconds: 45,
  min_same_lead_gap_seconds: 180,
  ai_hourly_cap: 30,
  max_catchup_age_seconds: 21600,
  closed_weekdays: "0",
  closed_dates: "2026-12-25",
  updated_at: 0,
};

describe("W1 drip days off: pure helpers", () => {
  it("parses and validates weekly off days and holiday dates", () => {
    expect(parseClosedWeekdays("0, 6,6,9,x,")).toEqual([0, 6]);
    expect(parseClosedWeekdays(null)).toEqual([]);
    expect(parseClosedDates("2026-12-25,2026-02-30,junk,2026-11-08,2026-12-25")).toEqual(["2026-11-08", "2026-12-25"]);
    expect(isValidDateKey("2028-02-29")).toBe(true);
    expect(isValidDateKey("2027-02-29")).toBe(false);
    expect(normalizeClosedWeekdays([6, 0, 0])).toEqual([0, 6]);
    expect(normalizeClosedWeekdays([0, 1, 2, 3, 4, 5, 6])).toBeNull(); // all week off: drips never go
    expect(normalizeClosedWeekdays([7])).toBeNull();
    expect(normalizeClosedWeekdays("0")).toBeNull();
    expect(normalizeClosedDates(["2026-12-25", " 2026-11-08 "])).toEqual(["2026-11-08", "2026-12-25"]);
    expect(normalizeClosedDates(["2026-13-01"])).toBeNull();
    expect(normalizeClosedDates(Array.from({ length: 101 }, (_, i) => `2027-01-01`.replace("01-01", `0${1 + (i % 9)}-${String(1 + Math.floor(i / 9)).padStart(2, "0")}`)))).toBeNull();
  });

  it("uses the desk timezone for the weekday and holiday", () => {
    // Sunday 00:30 IST is still Saturday 19:00 UTC: the desk timezone decides the day.
    expect(localWeekday(ist("2026-12-19T23:30:00"), TZ)).toBe(6);
    expect(localWeekday(ist("2026-12-20T00:30:00"), TZ)).toBe(0);
    expect(dayOffReason(ist("2026-12-20T00:30:00"), basePolicy, TZ)).toBe("weekly_off");
    expect(dayOffReason(ist("2026-12-25T11:00:00"), basePolicy, TZ)).toBe("holiday");
    expect(dayOffReason(ist("2026-12-21T11:00:00"), basePolicy, TZ)).toBeNull();
    expect(dripBlocked(ist("2026-12-21T08:00:00"), basePolicy, TZ)).toBe(true); // quiet hours
    expect(dripBlocked(ist("2026-12-21T10:00:00"), basePolicy, TZ)).toBe(false);
  });

  it("moves a drip off Sunday / a holiday to the next working morning after quiet hours", () => {
    expect(nextDripOpen(ist("2026-12-20T11:00:00"), basePolicy, TZ)).toBe(ist("2026-12-21T09:30:00"));
    expect(nextDripOpen(ist("2026-12-19T22:00:00"), basePolicy, TZ)).toBe(ist("2026-12-21T09:30:00")); // Sat night -> Mon
    expect(nextDripOpen(ist("2026-12-25T10:00:00"), basePolicy, TZ)).toBe(ist("2026-12-26T09:30:00"));
    // Holiday on Monday right after Sunday: Tuesday morning.
    const longWeekend = { ...basePolicy, closed_dates: "2026-12-21" };
    expect(nextDripOpen(ist("2026-12-20T11:00:00"), longWeekend, TZ)).toBe(ist("2026-12-22T09:30:00"));
    // Quiet hours off: midnight of the next working day.
    expect(nextDripOpen(ist("2026-12-20T11:00:00"), { ...basePolicy, quiet_hours_enabled: 0 }, TZ)).toBe(ist("2026-12-21T00:00:00"));
    // Working day, open time: unchanged.
    expect(nextDripOpen(ist("2026-12-21T12:34:56"), basePolicy, TZ)).toBe(ist("2026-12-21T12:34:56"));
    // No days off configured: same as before (quiet hours only).
    const none = { ...basePolicy, closed_weekdays: "", closed_dates: "" };
    expect(nextDripOpen(ist("2026-12-20T11:00:00"), none, TZ)).toBe(ist("2026-12-20T11:00:00"));
  });

  it("matches the old minute-by-minute quiet-hours roll on working days (incl. a DST zone)", () => {
    const none = { ...basePolicy, closed_weekdays: "", closed_dates: "" };
    for (const [p, tz] of [
      [none, TZ],
      [{ ...none, quiet_start: "13:00", quiet_end: "14:15" }, TZ],
      [{ ...none, quiet_start: "21:00", quiet_end: "08:00" }, "America/New_York"],
    ] as const) {
      for (let h = 0; h < 48; h += 1.25) {
        const t = ist("2026-11-01T00:00:00") + h * 3600_000 + 17_000; // spans the US DST change
        expect(nextDripOpen(t, p, tz)).toBe(nextOpenAtOrAfter(t, p, tz));
      }
    }
  });

  it("reports today's drip state for the dashboard", () => {
    const s = dripDayStatus(ist("2026-12-20T11:00:00"), basePolicy, TZ);
    expect(s).toMatchObject({ closedToday: true, reason: "weekly_off", weekday: "Sunday", closedWeekdays: [0] });
    expect(s.reopensAt).toBe(new Date(ist("2026-12-21T09:30:00")).toISOString());
    expect(s.upcomingHolidays).toEqual(["2026-12-25"]);
    expect(dripDayStatus(ist("2026-12-21T11:00:00"), basePolicy, TZ)).toMatchObject({ closedToday: false, reason: null, reopensAt: null });
  });
});

describe("W1 drip days off: web helpers", () => {
  it("toggles weekdays but never all seven", () => {
    expect(toggleWeekday([], 0)).toEqual([0]);
    expect(toggleWeekday([0, 6], 0)).toEqual([6]);
    expect(toggleWeekday([0, 1, 2, 3, 4, 5], 6)).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it("adds pasted holiday lists, reports junk, removes and labels", () => {
    const r = addHolidayDates(["2026-12-25"], "2027-03-04, 2026-11-08; 2026-02-30 diwali 2026-12-25");
    expect(r.dates).toEqual(["2026-11-08", "2026-12-25", "2027-03-04"]);
    expect(r.invalid).toEqual(["2026-02-30", "diwali"]);
    expect(addHolidayDates([], "").dates).toEqual([]);
    expect(removeHolidayDate(r.dates, "2026-12-25")).toEqual(["2026-11-08", "2027-03-04"]);
    expect(holidayLabel("2026-12-25")).toBe("25 Dec 2026 (Fri)");
    expect(upcomingHolidays(r.dates, "2026-12-16")).toEqual(["2026-12-25", "2027-03-04"]);
  });
  it("dashboard note only on a day off", () => {
    expect(dripDayNote(null)).toBeNull();
    expect(dripDayNote({ closedToday: false, reason: null, weekday: "Monday", reopensAt: null })).toBeNull();
    const n = dripDayNote({ closedToday: true, reason: "weekly_off", weekday: "Sunday", reopensAt: new Date(ist("2026-12-21T09:30:00")).toISOString() });
    expect(n).toMatch(/^Drip messages are paused: Sunday is your weekly off\. Manual messages and AI replies still go\. They start again /);
    expect(dripDayNote({ closedToday: true, reason: "holiday", weekday: "Friday", reopensAt: null })).toMatch(/today is a holiday/);
  });
});

describe("W1 drip days off: server behaviour", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-secret-w1-123456";
  const deviceId = "dev_01J0000000000000000000W1A1";
  let leadId: string;
  let lead2Id: string;

  const setNow = (ms: number) => vi.setSystemTime(ms);

  async function makeSequence(steps: { delaySeconds: number; body: string }[]) {
    const seq = await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: `GST reminders ${Math.random()}` } });
    const seqId = JSON.parse(seq.body).id as string;
    const put = await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps } });
    expect(put.statusCode).toBe(200);
    return seqId;
  }
  async function enroll(seqId: string, id: string, key: string) {
    const r = await app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": key }, payload: { leadId: id } });
    expect(r.statusCode).toBe(201);
    return JSON.parse(r.body).id as string;
  }
  async function putPolicy(payload: Record<string, unknown>) {
    return app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload });
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setNow(ist("2026-12-19T12:00:00")); // Saturday noon IST
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "CA Mehta", timezone: TZ, defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const stageId = JSON.parse((await app.inject({ method: "GET", url: "/api/v1/stages", headers })).body).items[0].id;
    leadId = JSON.parse((await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Rakesh Jain", phoneE164: "+919826012345", stageId } })).body).id;
    lead2Id = JSON.parse((await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Sunita Agrawal", phoneE164: "+919826054321", stageId } })).body).id;
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'Office PC', ?, ?, ?, 1)").run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 30 * 86400_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 1, quiet_start = '21:00', quiet_end = '09:30', min_automated_gap_seconds = 5, min_same_lead_gap_seconds = 5 WHERE id = 1").run();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  it("migration adds the columns; GET/PUT /desk-policy saves weekly off + holidays and validates", async () => {
    const cols = (await db.prepare("PRAGMA table_info(desk_policy)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("closed_weekdays");
    expect(cols).toContain("closed_dates");

    const before = JSON.parse((await app.inject({ method: "GET", url: "/api/v1/desk-policy", headers })).body);
    expect(before.closedWeekdays).toEqual([]);
    expect(before.closedDates).toEqual([]);

    const ok = await putPolicy({ closedWeekdays: [0], closedDates: ["2026-12-25", "2026-11-08", "2026-12-25"] });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ closedWeekdays: [0], closedDates: ["2026-11-08", "2026-12-25"], dripsRetimed: 0 });

    // Other saves keep them (the Settings page sends the whole policy; older clients send none).
    const other = await putPolicy({ dailyAutomatedCap: 60 });
    expect(JSON.parse(other.body)).toMatchObject({ closedWeekdays: [0], closedDates: ["2026-11-08", "2026-12-25"] });

    for (const bad of [{ closedWeekdays: [0, 1, 2, 3, 4, 5, 6] }, { closedWeekdays: [7] }, { closedDates: ["2026-02-30"] }, { closedDates: "2026-12-25" }]) {
      const r = await putPolicy(bad);
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).error.code).toBe("validation");
    }
  });

  it("enrolling on Saturday: a step that falls on Sunday is queued for Monday 09:30, not Sunday", async () => {
    await putPolicy({ closedWeekdays: [0] });
    const seqId = await makeSequence([{ delaySeconds: 86400, body: "Namaste {{first_name}} ji, GST return ke documents bhej dijiye" }]);
    const enrId = await enroll(seqId, leadId, "w1-sat");
    const row = await db.prepare("SELECT earliest_due_at, due_at FROM outbound_queue WHERE enrollment_id = ?").get(enrId) as { earliest_due_at: number; due_at: number };
    expect(row.earliest_due_at).toBe(ist("2026-12-20T12:00:00"));
    expect(row.due_at).toBe(ist("2026-12-21T09:30:00"));
  });

  it("on Sunday the claim holds drips (moved to Monday) but a manual message still goes", async () => {
    setNow(ist("2026-12-19T20:00:00")); // Saturday 8 pm: step due 11 pm -> quiet hours -> Sunday 09:30
    const seqId = await makeSequence([{ delaySeconds: 3 * 3600, body: "Reminder: TDS payment due" }]);
    await enroll(seqId, leadId, "w1-sun-drip"); // queued with no days off yet
    await db.prepare("UPDATE desk_policy SET closed_weekdays = '0' WHERE id = 1").run(); // set directly: no retime

    setNow(ist("2026-12-20T11:00:00")); // Sunday 11 am
    const first = await claimNext(db, deviceId, Date.now());
    expect(first.item).toBeNull();
    const held = await db.prepare("SELECT status, due_at FROM outbound_queue WHERE kind = 'sequence'").get() as { status: string; due_at: number };
    expect(held).toEqual({ status: "queued", due_at: ist("2026-12-21T09:30:00") });

    const manual = await app.inject({ method: "POST", url: `/api/v1/leads/${lead2Id}/send`, headers: { ...headers, "Idempotency-Key": "w1-manual" }, payload: { body: "Sir, Monday ko office aa jaiye" } });
    expect(manual.statusCode).toBe(201);
    const claimManual = await claimNext(db, deviceId, Date.now());
    expect(claimManual.item?.body).toBe("Sir, Monday ko office aa jaiye");

    // Monday 09:30 the drip goes.
    setNow(ist("2026-12-21T09:31:00"));
    const monday = await claimNext(db, deviceId, Date.now());
    expect(monday.item?.body).toBe("Reminder: TDS payment due");
  });

  it("next step after an ack skips a holiday (25 Dec) and the Sunday after it", async () => {
    await putPolicy({ closedWeekdays: [0], closedDates: ["2026-12-25", "2026-12-26"] });
    setNow(ist("2026-12-24T11:00:00")); // Thursday
    const seqId = await makeSequence([
      { delaySeconds: 0, body: "Step 1" },
      { delaySeconds: 86400, body: "Step 2" },
    ]);
    const enrId = await enroll(seqId, leadId, "w1-holiday");
    const c = await claimNext(db, deviceId, Date.now());
    expect(c.item?.body).toBe("Step 1");
    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${c.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: c.item!.claimToken, toJid: "919826012345@c.us", waMessageId: "true_919826012345@c.us_3EBW1" },
    });
    expect(ack.statusCode).toBe(200);
    const step2 = await db.prepare("SELECT body, earliest_due_at, due_at FROM outbound_queue WHERE enrollment_id = ? AND body = 'Step 2'").get(enrId) as { earliest_due_at: number; due_at: number };
    expect(step2.earliest_due_at).toBe(ist("2026-12-25T11:00:00"));
    expect(step2.due_at).toBe(ist("2026-12-28T09:30:00")); // Fri+Sat holidays, Sun weekly off -> Mon
  });

  it("saving new days off moves already-queued drips (10k-lead backlog safe), never manual or scheduled rows", async () => {
    const seqId = await makeSequence([{ delaySeconds: 86400, body: "Day 1 drip" }]);
    await enroll(seqId, leadId, "w1-retime-1"); // due Sunday 12:00 (no days off yet)
    await enroll(seqId, lead2Id, "w1-retime-2");
    // A scheduled message the operator chose for Sunday stays.
    const sched = await app.inject({ method: "POST", url: "/api/v1/scheduled-messages", headers: { ...headers, "Idempotency-Key": "w1-sched" }, payload: { leadId, body: "Sunday wishes", dueAt: new Date(ist("2026-12-20T10:00:00")).toISOString() } });
    expect([200, 201]).toContain(sched.statusCode);

    const r = await putPolicy({ closedWeekdays: [0] });
    expect(JSON.parse(r.body).dripsRetimed).toBe(2);
    const drips = await db.prepare("SELECT due_at FROM outbound_queue WHERE kind = 'sequence'").all() as { due_at: number }[];
    expect(drips.map((d) => d.due_at)).toEqual([ist("2026-12-21T09:30:00"), ist("2026-12-21T09:30:00")]);
    const other = await db.prepare("SELECT kind, due_at FROM outbound_queue WHERE kind <> 'sequence'").all() as { kind: string; due_at: number }[];
    for (const o of other) expect(o.due_at).toBe(ist("2026-12-20T10:00:00"));

    // Saving again changes nothing more.
    expect(JSON.parse((await putPolicy({ closedWeekdays: [0] })).body).dripsRetimed).toBe(0);
  });

  it("retimeQueuedDrips pages through more than 500 rows", async () => {
    const now = Date.now();
    const sunday = ist("2026-12-20T12:00:00");
    await db.transaction(async () => {
      for (let i = 0; i < 1203; i++) {
        await db.prepare(`
          INSERT INTO outbound_queue (id, lead_id, body, kind, status, earliest_due_at, due_at, idempotency_key, allow_during_quiet_hours, created_at)
          VALUES (?, ?, 'x', 'sequence', 'queued', ?, ?, ?, 0, ?)
        `).run(`out_w1_${String(i).padStart(5, "0")}`, leadId, sunday, sunday, `w1-bulk-${i}`, now);
      }
    });
    const policy = { ...basePolicy, closed_dates: "" };
    expect(await retimeQueuedDrips(db, policy, TZ, now)).toBe(1203);
    const left = await db.prepare("SELECT COUNT(*) AS n FROM outbound_queue WHERE due_at = ?").get(sunday) as { n: number };
    expect(Number(left.n)).toBe(0);
  });

  it("/status tells the dashboard drips are off today and when they restart", async () => {
    await putPolicy({ closedWeekdays: [0] });
    setNow(ist("2026-12-20T11:00:00"));
    const s = JSON.parse((await app.inject({ method: "GET", url: "/api/v1/status", headers })).body);
    expect(s.dripDays).toMatchObject({ closedToday: true, reason: "weekly_off", weekday: "Sunday", reopensAt: new Date(ist("2026-12-21T09:30:00")).toISOString() });
    setNow(ist("2026-12-21T11:00:00"));
    const m = JSON.parse((await app.inject({ method: "GET", url: "/api/v1/status", headers })).body);
    expect(m.dripDays).toMatchObject({ closedToday: false, reason: null });
  });
});
