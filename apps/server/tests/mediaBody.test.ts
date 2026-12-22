import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import {
  describeWaMessage,
  displayMessageBody,
  looksLikeBase64Media,
  sanitizeMessageBody,
  enrollmentSummaryText,
} from "@leaddesk/shared";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// The live photos (2026-12-06) were stored as "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEABsbGxscGx..."
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEABsbGxscGx" + "A".repeat(900) + "/Z";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk" + "B".repeat(300);

describe("N16: media bodies (shared helpers)", () => {
  it("spots base64 files, not normal text", () => {
    expect(looksLikeBase64Media(JPEG)).toBe("image");
    expect(looksLikeBase64Media(PNG)).toBe("image");
    expect(looksLikeBase64Media("data:image/jpeg;base64,/9j/4AAQ")).toBe("image");
    expect(looksLikeBase64Media("data:application/pdf;base64,JVBERi0x")).toBe("document");
    expect(looksLikeBase64Media(randomBytes(300).toString("base64"))).toBe("media");
    expect(looksLikeBase64Media("haha".repeat(80))).toBeNull();
    expect(looksLikeBase64Media("Hello, I need 20 taps for my shop in Mayapuri")).toBeNull();
    expect(looksLikeBase64Media("https://example.com/" + "a".repeat(300))).toBeNull();
    expect(looksLikeBase64Media("Thanks")).toBeNull();
    expect(looksLikeBase64Media("STOP")).toBeNull();
  });

  it("sanitizes what the server stores", () => {
    expect(sanitizeMessageBody(JPEG)).toEqual({ body: "📷 Photo", mediaType: "image" });
    expect(sanitizeMessageBody(JPEG, "sticker")).toEqual({ body: "🏷️ Sticker", mediaType: "sticker" });
    expect(sanitizeMessageBody("📷 Photo Rate?", "image")).toEqual({ body: "📷 Photo Rate?", mediaType: "image" });
    expect(sanitizeMessageBody("", "ptt")).toEqual({ body: "🎤 Voice message", mediaType: "ptt" });
    expect(sanitizeMessageBody("hi", "chat")).toEqual({ body: "hi", mediaType: null });
    const long = sanitizeMessageBody("x ".repeat(3000));
    expect(long.body.length).toBe(4096);
    expect(long.body.endsWith("…")).toBe(true);
  });

  it("describes wa-js messages: type + caption, never base64; fromMe from msg.id", () => {
    expect(describeWaMessage({ type: "image", body: JPEG, caption: "Is this in stock?", id: { fromMe: false } }))
      .toEqual({ fromMe: false, body: "📷 Photo Is this in stock?", mediaType: "image" });
    expect(describeWaMessage({ type: "sticker", body: JPEG, id: { fromMe: false } }).body).toBe("🏷️ Sticker");
    expect(describeWaMessage({ type: "document", body: PNG, caption: "quote.pdf", id: {} }).body).toBe("📄 Document quote.pdf");
    expect(describeWaMessage({ type: "chat", body: "Hello", id: { fromMe: true } })).toEqual({ fromMe: true, body: "Hello", mediaType: null });
    // msg.fromMe undefined, id.fromMe true -> ours (the N17 root cause in the bridge)
    expect(describeWaMessage({ type: "chat", body: "Hi", fromMe: undefined, id: { fromMe: true } }).fromMe).toBe(true);
    expect(describeWaMessage({ type: "chat", body: "Hi", id: { _serialized: "true_91@c.us_ABC" } }).fromMe).toBe(true);
    expect(describeWaMessage({ type: "chat", body: "Hi", id: { fromMe: false, _serialized: "false_91@c.us_ABC" } }).fromMe).toBe(false);
    expect(describeWaMessage({ type: "e2e_notification", body: "x" }).body).toBe("");
    expect(describeWaMessage({ type: "chat", body: "ha ".repeat(2000) }).body.length).toBe(4096);
  });

  it("shows legacy base64 rows as a placeholder", () => {
    expect(displayMessageBody(JPEG)).toBe("📷 Photo");
    expect(displayMessageBody("Normal text")).toBe("Normal text");
  });

  it("N18: says why a sequence ended", () => {
    expect(enrollmentSummaryText({ status: "stopped", stopReason: "replied", stepsSent: 1, totalSteps: 8 })).toBe("Stopped after step 1 of 8 — lead replied");
    expect(enrollmentSummaryText({ status: "stopped", stopReason: "replied", stepsSent: 0, totalSteps: 8 })).toBe("Stopped before the first message — lead replied");
    expect(enrollmentSummaryText({ status: "stopped", stopReason: "opted_out" })).toBe("Opted out — lead sent STOP");
    expect(enrollmentSummaryText({ status: "completed", stopReason: null, totalSteps: 3 })).toBe("Completed — all 3 steps sent");
    expect(enrollmentSummaryText({ status: "cancelled", stopReason: "cancelled" })).toBe("Cancelled by you");
    expect(enrollmentSummaryText({ status: "active" })).toBe("Running");
  });
});

describe("N16: inbound media through the API", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-media-123456";

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const login = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Ada", timezone: "UTC", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${login.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare("INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated) VALUES ('dev_m', 'D', ?, ?, ?, 1)").run(sha256(deviceToken), now, now);
  });
  afterEach(async () => {
    await app.close();
  });

  const send = (id: string, body: string, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST",
      url: "/api/v1/extension/inbound",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        waMessageId: id, chatJid: "919811100000@c.us", senderJid: "919811100000@c.us", senderLid: null,
        senderPhoneUser: "919811100000", fromMe: false, body, waTimestamp: new Date().toISOString(), chatKind: "direct",
        fromJid: "919811100000@c.us", toJid: "operator@c.us", ...extra,
      },
    });

  it("old extension sending base64 (even > 4096 chars) stores '📷 Photo', not the base64 and not a 400", async () => {
    const small = await send("false_919811100000@c.us_P1", JPEG);
    expect(small.statusCode).toBe(200);
    const big = await send("false_919811100000@c.us_P2", "/9j/" + "Q".repeat(9000));
    expect(big.statusCode).toBe(200);
    expect(big.json().stored).toBe(true);
    const rows = await db.prepare("SELECT body, media_type FROM message_log ORDER BY wa_message_id").all() as any[];
    expect(rows).toEqual([{ body: "📷 Photo", media_type: "image" }, { body: "📷 Photo", media_type: "image" }]);
  });

  it("new extension: type + caption is stored as is, with media_type", async () => {
    await send("false_919811100000@c.us_P3", "📷 Photo Rate batao", { mediaType: "image" });
    const row = await db.prepare("SELECT body, media_type FROM message_log").get() as any;
    expect(row).toEqual({ body: "📷 Photo Rate batao", media_type: "image" });
  });

  it("GET /messages shows legacy base64 rows as a placeholder and returns mediaType", async () => {
    await send("false_919811100000@c.us_T1", "Hello");
    const leadId = (await db.prepare("SELECT lead_id FROM message_log").get() as any).lead_id;
    // A row stored before the fix (raw base64 body, no media_type)
    await db.prepare(`INSERT INTO message_log (id, lead_id, direction, wa_message_id, body, from_jid, to_jid, from_me, wa_timestamp, created_at)
      VALUES ('msg_legacy', ?, 'inbound', 'false_legacy', ?, 'a', 'b', 0, ?, ?)`).run(leadId, JPEG, Date.now(), Date.now() + 5);
    const list = (await app.inject({ method: "GET", url: `/api/v1/messages?leadId=${leadId}`, headers })).json().items as any[];
    const legacy = list.find((m) => m.id === "msg_legacy");
    expect(legacy.body).toBe("📷 Photo");
    expect(legacy.mediaType).toBe("image");
    expect(list.find((m) => m.body === "Hello").mediaType).toBeNull();
  });
});
