import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { claimNext } from "../src/queue.js";
import { sniffImageMime } from "../src/routes/media.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

const WEB = { "x-leaddesk-client": "web" };
// Smallest valid PNG / JPEG / WebP headers: only the signature is checked.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg-body")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

describe("image type sniffing", () => {
  it("recognises JPEG, PNG and WebP by their bytes only", () => {
    expect(sniffImageMime(PNG)).toBe("image/png");
    expect(sniffImageMime(JPEG)).toBe("image/jpeg");
    expect(sniffImageMime(WEBP)).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("GIF89a....."))).toBeNull();
    expect(sniffImageMime(Buffer.from("<svg></svg>"))).toBeNull();
  });
});

describe("images on sequence steps", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let leadId: string;
  const deviceToken = "dev-token-media-1234567890";
  const deviceId = "dev_01J0000000000000000MEDIA1";
  const cookieOf = (res: any) => `leaddesk_session=${res.cookies.find((c: any) => c.name === "leaddesk_session")!.value}`;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: cookieOf(login), ...WEB };
    const stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    leadId = (await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName: "Ravi Kumar", phoneE164: "+919811100001", stageId } })).json().id;
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES (?, 'D', ?, ?, ?, 1)").run(deviceId, sha256(deviceToken), now, now);
    await db.prepare("UPDATE sender_lease SET device_id = ?, lease_until = ?, grace_until = NULL WHERE id = 1").run(deviceId, now + 3600_000);
    await db.prepare("UPDATE desk_policy SET quiet_hours_enabled = 0, min_automated_gap_seconds = 0, min_same_lead_gap_seconds = 0 WHERE id = 1").run();
  });
  afterEach(async () => {
    await app.close();
  });

  const upload = (payload: unknown, h = headers) => app.inject({ method: "POST", url: "/api/v1/media", headers: h, payload: payload as any });

  it("upload: checks type and size, dedupes, serves the bytes to the operator only", async () => {
    expect((await upload({})).statusCode).toBe(400);
    expect((await upload({ dataBase64: Buffer.from("GIF89a-not-allowed").toString("base64") })).statusCode).toBe(415);
    const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]);
    expect((await upload({ dataBase64: big.toString("base64") })).statusCode).toBe(413);
    expect((await app.inject({ method: "POST", url: "/api/v1/media", headers: { cookie: headers.cookie! }, payload: { dataBase64: PNG.toString("base64") } })).statusCode).toBe(403);

    const first = await upload({ filename: "offer", dataBase64: `data:image/png;base64,${PNG.toString("base64")}` });
    expect(first.statusCode).toBe(201);
    const media = first.json();
    expect(media).toMatchObject({ mime: "image/png", size: PNG.length, filename: "offer.png", url: `/api/v1/media/${media.id}` });
    expect(media.id).toMatch(/^med_/);
    // The same picture again reuses the stored copy.
    const again = await upload({ filename: "other.png", dataBase64: PNG.toString("base64") });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(media.id);

    const get = await app.inject({ method: "GET", url: media.url, headers: { cookie: headers.cookie! } });
    expect(get.statusCode).toBe(200);
    expect(get.headers["content-type"]).toBe("image/png");
    expect(get.rawPayload.equals(PNG)).toBe(true);
    expect((await app.inject({ method: "GET", url: media.url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/media/med_01NOTTHERE0000000000000000", headers })).statusCode).toBe(404);
  });

  it("a step's image goes onto its queued message, the extension can fetch it, and the log records it", async () => {
    const media = (await upload({ filename: "catalog.jpg", dataBase64: JPEG.toString("base64") })).json();
    const seqId = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "Catalog" } })).json().id;

    const bad = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${seqId}/steps`,
      headers,
      payload: { steps: [{ delaySeconds: 0, body: "Hi", mediaId: "med_01NOTTHERE0000000000000000" }] },
    });
    expect(bad.statusCode).toBe(400);

    const put = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${seqId}/steps`,
      headers,
      payload: {
        steps: [
          { delaySeconds: 0, body: "Hi {{first_name}}, our catalog 👇", mediaId: media.id },
          { delaySeconds: 60, body: "Any questions?" },
        ],
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json().steps[0]).toMatchObject({ mediaId: media.id, media: { id: media.id, mime: "image/jpeg", filename: "catalog.jpg" } });
    expect(put.json().steps[1]).toMatchObject({ mediaId: null, media: null });
    const read = (await app.inject({ method: "GET", url: `/api/v1/sequences/${seqId}`, headers })).json();
    expect(read.steps[0].media.url).toBe(media.url);

    const enr = await app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": "m1" }, payload: { leadId } });
    expect(enr.statusCode).toBe(201);
    const outbound = (await app.inject({ method: "GET", url: "/api/v1/outbound", headers })).json().items;
    expect(outbound[0]).toMatchObject({ body: "Hi Ravi, our catalog 👇", mediaId: media.id });

    const claim = await claimNext(db, deviceId, Date.now());
    expect(claim.item).toMatchObject({ body: "Hi Ravi, our catalog 👇", media: { id: media.id, mime: "image/jpeg", filename: "catalog.jpg", size: JPEG.length } });

    const bytes = await app.inject({ method: "GET", url: `/api/v1/extension/media/${media.id}`, headers: { authorization: `Bearer ${deviceToken}` } });
    expect(bytes.statusCode).toBe(200);
    expect(bytes.headers["content-type"]).toBe("image/jpeg");
    expect(bytes.rawPayload.equals(JPEG)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/v1/extension/media/${media.id}`, headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);

    const ack = await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${claim.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: claim.item!.claimToken, toJid: "919811100001@c.us", waMessageId: "true_919811100001@c.us_IMG1" },
    });
    expect(ack.statusCode).toBe(200);
    const log = (await app.inject({ method: "GET", url: `/api/v1/messages?leadId=${leadId}`, headers })).json().items;
    expect(log.find((m: any) => m.waMessageId === "true_919811100001@c.us_IMG1")).toMatchObject({ mediaId: media.id });

    // Step 2 is text only.
    const next = (await db.prepare("SELECT body, media_id FROM outbound_queue WHERE status = 'queued' AND lead_id = ?").all(leadId)) as any[];
    expect(next).toEqual([{ body: "Any questions?", media_id: null }]);
    const claim2 = await claimNext(db, deviceId, Date.now() + 61_000);
    expect(claim2.item).toBeTruthy();
    expect(claim2.item).not.toHaveProperty("media");
  });

  it("adding an image to a step leads are waiting on updates their queued message", async () => {
    const seqId = (await app.inject({ method: "POST", url: "/api/v1/sequences", headers, payload: { name: "Later image" } })).json().id;
    const steps = [
      { delaySeconds: 0, body: "Hello" },
      { delaySeconds: 3600, body: "Here is the price list" },
    ];
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps } });
    await app.inject({ method: "POST", url: `/api/v1/sequences/${seqId}/enrollments`, headers: { ...headers, "Idempotency-Key": "m2" }, payload: { leadId } });
    const c = await claimNext(db, deviceId, Date.now());
    await app.inject({
      method: "POST",
      url: `/api/v1/extension/outbound/${c.item!.outboundId}/ack`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { claimToken: c.item!.claimToken, toJid: "919811100001@c.us", waMessageId: "true_919811100001@c.us_T1" },
    });

    const media = (await upload({ filename: "prices.webp", dataBase64: WEBP.toString("base64") })).json();
    const put = await app.inject({
      method: "PUT",
      url: `/api/v1/sequences/${seqId}/steps`,
      headers,
      payload: { steps: [steps[0], { ...steps[1], mediaId: media.id }] },
    });
    expect(put.json()).toMatchObject({ inUse: true, updatedQueuedMessages: 1 });
    let q = (await db.prepare("SELECT media_id FROM outbound_queue WHERE status = 'queued' AND lead_id = ?").get(leadId)) as any;
    expect(q.media_id).toBe(media.id);

    // Removing it again takes it off the waiting message too.
    await app.inject({ method: "PUT", url: `/api/v1/sequences/${seqId}/steps`, headers, payload: { steps: [steps[0], { ...steps[1], mediaId: null }] } });
    q = (await db.prepare("SELECT media_id FROM outbound_queue WHERE status = 'queued' AND lead_id = ?").get(leadId)) as any;
    expect(q.media_id).toBeNull();
  });

  it("another account's session or device cannot read an image", async () => {
    const media = (await upload({ dataBase64: PNG.toString("base64") })).json();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/admin/accounts",
      headers,
      payload: { businessName: "Shop Two", ownerName: "Riya", ownerEmail: "riya@shop.in", timezone: "Asia/Kolkata", defaultCountry: "IN", trialDays: 7 },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { login } = created.json();
    const signedIn = await app.inject({ method: "POST", url: "/api/v1/session", headers: WEB, payload: { email: login.email, password: login.password } });
    const other = { cookie: cookieOf(signedIn), ...WEB };
    expect((await app.inject({ method: "GET", url: media.url, headers: other })).statusCode).toBe(404);

    const code = (await app.inject({ method: "POST", url: "/api/v1/pairing-codes", headers: other })).json().code;
    const pair = await app.inject({ method: "POST", url: "/api/v1/extension/pair", payload: { code, label: "Chrome" } });
    expect(pair.statusCode).toBe(201);
    const res = await app.inject({ method: "GET", url: `/api/v1/extension/media/${media.id}`, headers: { authorization: `Bearer ${pair.json().deviceToken}` } });
    expect(res.statusCode).toBe(404);
  });
});
