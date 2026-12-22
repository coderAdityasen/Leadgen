import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { localMidnight } from "../src/routes/reports.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

const DAY = 86_400_000;
const TZ = "Asia/Kolkata";

/** YYYY-MM-DD of `ms` in Asia/Kolkata. */
const istDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(ms));

describe("localMidnight", () => {
  it("finds the start of a local day, including half-hour and DST zones", () => {
    expect(new Date(localMidnight(2026, 12, 22, "Asia/Kolkata")).toISOString()).toBe("2026-12-21T18:30:00.000Z");
    expect(new Date(localMidnight(2026, 12, 22, "UTC")).toISOString()).toBe("2026-12-22T00:00:00.000Z");
    // New York on a summer day is UTC-4, on a winter day UTC-5.
    expect(new Date(localMidnight(2026, 7, 1, "America/New_York")).toISOString()).toBe("2026-07-01T04:00:00.000Z");
    expect(new Date(localMidnight(2026, 12, 1, "America/New_York")).toISOString()).toBe("2026-12-01T05:00:00.000Z");
  });
});

describe("GET /reports/overview (dashboard analytics)", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Dr Meera",
      timezone: TZ,
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (url: string) => app.inject({ method: "GET", url: `/api/v1${url}`, headers });
  let phoneSeq = 0;
  const createLead = async (name: string, extra: Record<string, unknown> = {}) => {
    phoneSeq++;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/leads",
      headers,
      payload: { displayName: name, phoneE164: `+9198000000${String(phoneSeq).padStart(2, "0")}`, stageId: stages[0]!.id, ...extra },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };
  let msgSeq = 0;
  const logMessage = async (leadId: string, direction: "inbound" | "outbound", at: number) => {
    msgSeq++;
    await db
      .prepare(`
        INSERT INTO message_log (id, lead_id, direction, wa_message_id, body, from_jid, to_jid, from_me, wa_timestamp, created_at)
        VALUES (?, ?, ?, ?, 'hi', 'a@c.us', 'b@c.us', ?, ?, ?)
      `)
      .run(`msg_${msgSeq}`, leadId, direction, `wa_${msgSeq}`, direction === "outbound" ? 1 : 0, at, at);
  };

  it("accepts only 7, 30 or 90 days", async () => {
    expect((await get("/reports/overview?days=14")).statusCode).toBe(400);
    expect((await get("/reports/overview?days=7")).statusCode).toBe(200);
    expect((await get("/reports/overview")).json().range.days).toBe(30);
  });

  it("needs a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/reports/overview" });
    expect(res.statusCode).toBe(401);
  });

  it("returns one row per local day and zeros on an empty desk", async () => {
    const body = (await get("/reports/overview?days=7")).json();
    expect(body.range.timezone).toBe(TZ);
    expect(body.daily).toHaveLength(7);
    expect(body.daily[6].date).toBe(istDay(Date.now()));
    expect(body.totals).toMatchObject({ newLeads: 0, activeLeads: 0, sent: 0, received: 0, contacted: 0, replyRate: null, won: 0, wonRate: null });
    expect(body.totals.wonStageName).toBe("Won");
    expect(body.stages.map((s: any) => s.name)).toEqual(stages.map((s) => s.name));
    expect(body.origins.map((o: any) => o.via)).toEqual(["inbound", "manual", "import", "extension", "other"]);
  });

  it("counts leads, messages, replies, wins, sources and origins in the operator's days", async () => {
    const now = Date.now();
    const a = await createLead("Asha", { source: "Meta ads" });
    const b = await createLead("Bharat", { source: "meta ADS" });
    const c = await createLead("Chitra");
    const old = await createLead("Old lead");
    const dup = await createLead("Duplicate");

    // Asha arrived 10 minutes after local midnight yesterday: that is yesterday in India but
    // the day before in UTC, so it proves days are local.
    const y = istDay(now - DAY).split("-").map(Number) as [number, number, number];
    const ashaAt = localMidnight(y[0], y[1], y[2], TZ) + 10 * 60_000;
    await db.prepare("UPDATE lead SET created_at = ? WHERE id = ?").run(ashaAt, a);
    // Old lead: 40 days ago, outside the 30-day range but inside the previous 30 days.
    await db.prepare("UPDATE lead SET created_at = ? WHERE id = ?").run(now - 40 * DAY, old);
    // A merged duplicate is never a new lead.
    await db.prepare("UPDATE lead SET merged_into = ?, archived_at = ? WHERE id = ?").run(a, now, dup);
    // Chitra is won.
    const won = stages.find((s) => s.name === "Won")!;
    expect((await app.inject({ method: "PATCH", url: `/api/v1/leads/${c}`, headers, payload: { stageId: won.id } })).statusCode).toBe(200);

    // Asha and Bharat were messaged; only Asha wrote back after that.
    await logMessage(a, "outbound", now - 2 * DAY);
    await logMessage(a, "inbound", now - 2 * DAY + 60_000);
    await logMessage(b, "inbound", now - 3 * DAY); // before our first message: not a reply
    await logMessage(b, "outbound", now - DAY);
    await logMessage(b, "outbound", now - 45 * DAY); // previous period

    const body = (await get("/reports/overview?days=30")).json();
    expect(body.daily).toHaveLength(30);
    expect(body.totals.newLeads).toBe(3); // Asha, Bharat, Chitra (not Old lead, not the duplicate)
    expect(body.totals.newLeadsPrev).toBe(1); // Old lead
    expect(body.totals.activeLeads).toBe(4); // the duplicate is archived
    expect(body.totals.sent).toBe(2);
    expect(body.totals.sentPrev).toBe(1);
    expect(body.totals.received).toBe(2);
    expect(body.totals.contacted).toBe(2);
    expect(body.totals.replied).toBe(1);
    expect(body.totals.replyRate).toBe(50);
    expect(body.totals.won).toBe(1);
    expect(body.totals.wonRate).toBe(33.3);

    const byDate = new Map(body.daily.map((d: any) => [d.date, d]));
    expect((byDate.get(istDay(ashaAt)) as any).newLeads).toBe(1);
    expect(body.daily.reduce((n: number, d: any) => n + d.newLeads, 0)).toBe(3);

    // Source names are grouped without regard to case; leads without a source are "not set" (null).
    expect(body.sources).toEqual([
      { name: "Meta ads", count: 2 },
      { name: null, count: 1 },
    ]);
    expect(body.origins.find((o: any) => o.via === "manual").count).toBe(3);
    expect(body.stages.find((s: any) => s.name === "Won").count).toBe(1);
  });
});
