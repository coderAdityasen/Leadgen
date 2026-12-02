import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { normalizeTags, splitTagText } from "../src/leadSource.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// grok/bug-fixing Phase 4: lead source, campaign, tags and the source report.
describe("Phase 4 tag helpers", () => {
  it("normalises and splits tags", () => {
    expect(normalizeTags([" VIP ", "vip", "Implant  Nov", ""])).toEqual(["vip", "implant nov"]);
    expect(normalizeTags(["x".repeat(41)])).toBeNull();
    expect(normalizeTags("vip")).toBeNull();
    expect(splitTagText("vip, jee 2027; follow up|hot")).toEqual(["vip", "jee 2027", "follow up", "hot"]);
  });
});

describe("Phase 4 lead source / campaign / tags", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Dr Meera",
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
  const get = async (url: string) => (await app.inject({ method: "GET", url: `/api/v1${url}`, headers })).json();

  it("has a default, editable source list", async () => {
    const list = await get("/lead-sources");
    expect(list.items.map((i: any) => i.name)).toContain("Meta ads");
    const put = await app.inject({ method: "PUT", url: "/api/v1/lead-sources", headers, payload: { items: ["Meta ads", "Practo", "Google ads"] } });
    expect(put.statusCode).toBe(200);
    expect(put.json().items.map((i: any) => i.name)).toEqual(["Meta ads", "Practo", "Google ads"]);
    const dup = await app.inject({ method: "PUT", url: "/api/v1/lead-sources", headers, payload: { items: ["A", "a"] } });
    expect(dup.statusCode).toBe(400);
  });

  it("creates and edits leads with source, campaign and tags; unknown source is refused", async () => {
    const res = await post("/leads", {
      displayName: "Patient A", phoneE164: "+919800000001", stageId: stages[0]!.id,
      source: "meta ADS", campaign: "Implant Nov – Meta", tags: ["Implant", "VIP"],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ source: "Meta ads", campaign: "Implant Nov – Meta", tags: ["implant", "vip"] });
    const id = res.json().id;

    const bad = await post("/leads", { displayName: "B", phoneE164: "+919800000002", source: "Instagram" });
    expect(bad.statusCode).toBe(400);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lead WHERE display_name = 'B'").get()).toEqual({ n: 0 });

    const patch = await app.inject({ method: "PATCH", url: `/api/v1/leads/${id}`, headers, payload: { source: "Justdial", addTags: ["follow up"], removeTags: ["vip"] } });
    expect(patch.statusCode).toBe(200);
    const after = await get(`/leads/${id}`);
    expect(after).toMatchObject({ source: "Justdial", tags: ["follow up", "implant"] });
  });

  it("leads auto-created from WhatsApp get the desk's default source", async () => {
    const policy = await app.inject({ method: "PUT", url: "/api/v1/desk-policy", headers, payload: { defaultInboundSource: "whatsapp – DIRECT" } });
    expect(policy.json().defaultInboundSource).toBe("WhatsApp – direct");
    const deviceToken = "dev-token-phase4-123456";
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_p4', 'D', ?, ?, ?, 1)")
      .run(sha256(deviceToken), now, now);
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: "false_919811111111@c.us_P4", chatJid: "919811111111@c.us", senderJid: "919811111111@c.us",
        senderLid: null, senderPhoneUser: "919811111111", fromMe: false, body: "Implant price?",
        waTimestamp: new Date().toISOString(), chatKind: "direct", fromJid: "919811111111@c.us", toJid: "op@c.us", contactName: "Sunita",
      },
    });
    const lead = await get(`/leads/${r.json().leadId}`);
    expect(lead).toMatchObject({ displayName: "Sunita", source: "WhatsApp – direct" });
  });

  it("board filters by source / campaign / tag, bulk sets source and tags", async () => {
    const mk = async (i: number, source: string | null, campaign?: string) =>
      (await post("/leads", { displayName: `P${i}`, phoneE164: `+91980000${String(i).padStart(4, "0")}`, stageId: stages[0]!.id, source, campaign })).json().id;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await mk(i, i < 4 ? "Meta ads" : null, i < 2 ? "Implant Nov" : undefined));

    const meta = await get("/leads/board?source=Meta%20ads");
    expect(meta.stages[0].matching).toBe(4);
    const none = await get("/leads/board?source=__none__");
    expect(none.stages[0].matching).toBe(2);
    const camp = await get("/leads/board?campaign=implant%20nov");
    expect(camp.stages[0].matching).toBe(2);

    const bulk = await post("/leads/bulk", { filter: { source: "__none__" }, action: "patch", patch: { source: "Referral", addTags: ["Walk In"] } });
    expect(bulk.json()).toMatchObject({ matched: 2, changed: 2 });
    const tagged = await get("/leads/board?tag=walk%20in");
    expect(tagged.items.map((l: any) => l.source)).toEqual(["Referral", "Referral"]);
    expect(tagged.items[0].tags).toEqual(["walk in"]);
  });

  it("CSV import carries source, campaign and tags and adds new sources to the list", async () => {
    const csv = "name,phone,source,campaign,tags\nA,9800000101,Meta ads,Implant Nov,\"vip, implant\"\nB,9800000102,Instagram,,\n";
    const dry = (await post("/leads/import", { csv, dryRun: true })).json();
    expect(dry.newSources).toEqual(["Instagram"]);
    expect((await get("/lead-sources")).items.some((i: any) => i.name === "Instagram")).toBe(false);
    const res = (await post("/leads/import", { csv })).json();
    expect(res.created).toBe(2);
    expect((await get("/lead-sources")).items.some((i: any) => i.name === "Instagram")).toBe(true);
    const a = (await get("/leads/board?tag=vip")).items[0];
    expect(a).toMatchObject({ displayName: "A", source: "Meta ads", campaign: "Implant Nov", tags: ["implant", "vip"] });
  });

  it("source report: leads per source, per stage, replied and won %", async () => {
    const won = stages.find((s) => /won/i.test(s.name))!;
    const plan: [string | null, string][] = [
      ["Meta ads", won.id], ["Meta ads", stages[0]!.id], ["Meta ads", stages[0]!.id], ["Meta ads", won.id],
      ["Google ads", won.id], ["Google ads", stages[0]!.id],
      [null, stages[0]!.id],
    ];
    let i = 0;
    for (const [source, stageId] of plan) {
      const id = (await post("/leads", { displayName: `L${i}`, phoneE164: `+91981000${String(i).padStart(4, "0")}`, stageId, source })).json().id;
      if (i % 2 === 0) await db.prepare("UPDATE lead SET last_inbound_at = ? WHERE id = ?").run(Date.now(), id);
      i++;
    }
    const rep = await get("/reports/sources");
    expect(rep.wonStageId).toBe(won.id);
    const meta = rep.items.find((x: any) => x.source === "Meta ads");
    expect(meta).toMatchObject({ total: 4, won: 2, wonRate: 50, replied: 2, replyRate: 50 });
    expect(meta.byStage[stages[0]!.id]).toBe(2);
    expect(rep.items.find((x: any) => x.source === null)).toMatchObject({ total: 1, won: 0 });
    expect(rep.totals).toMatchObject({ total: 7, won: 3 });
    expect(rep.items[0].source).toBe("Meta ads"); // sorted by volume

    const future = await get(`/reports/sources?from=${encodeURIComponent(new Date(Date.now() + 3600_000).toISOString())}`);
    expect(future.items).toEqual([]);
    const byCampaign = await get("/reports/sources?groupBy=campaign");
    expect(byCampaign.groupBy).toBe("campaign");
  });
});
