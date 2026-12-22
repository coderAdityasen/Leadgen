/**
 * Images attached to sequence steps.
 *
 *   POST /media                 operator: upload one image (JSON { filename, dataBase64 })
 *   GET  /media/:mediaId        operator: the image bytes (thumbnails in the builder)
 *   GET  /extension/media/:id   extension device: the image bytes, to send through WhatsApp Web
 *
 * Images live in the account's own database, so another account's session or device can
 * never reach them (each request only ever sees its own account database).
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { createHash } from "node:crypto";
import { generateUlid } from "@leaddesk/shared";
import type { Db } from "../db.js";
import { requireExtensionDevice, requireOperatorSession } from "../auth.js";

export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const MEDIA_MIME = ["image/jpeg", "image/png", "image/webp"] as const;
export type MediaMime = (typeof MEDIA_MIME)[number];

const MEDIA_ID = /^med_[0-9A-Za-z]{10,40}$/;

/** The real type of the bytes, from their signature (the browser's claim is not trusted). */
export function sniffImageMime(bytes: Buffer): MediaMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

export interface MediaMeta {
  id: string;
  mime: string;
  size: number;
  filename: string;
}

export function mediaToApi(m: MediaMeta) {
  return { id: m.id, mime: m.mime, size: m.size, filename: m.filename, url: `/api/v1/media/${m.id}` };
}

/** Metadata (no bytes) for one asset, or undefined. */
export async function getMediaMeta(db: Db, id: string): Promise<MediaMeta | undefined> {
  if (!MEDIA_ID.test(id)) return undefined;
  return (await db.prepare("SELECT id, mime, size, filename FROM media_asset WHERE id = ?").get(id)) as MediaMeta | undefined;
}

/** Metadata for several assets, keyed by id. */
export async function mediaMetaMap(db: Db, ids: (string | null | undefined)[]): Promise<Map<string, MediaMeta>> {
  const unique = [...new Set(ids.filter((x): x is string => typeof x === "string" && MEDIA_ID.test(x)))];
  const out = new Map<string, MediaMeta>();
  if (!unique.length) return out;
  const rows = (await db
    .prepare(`SELECT id, mime, size, filename FROM media_asset WHERE id IN (${unique.map(() => "?").join(",")})`)
    .all(...unique)) as MediaMeta[];
  for (const r of rows) out.set(r.id, r);
  return out;
}

function cleanFilename(raw: unknown, mime: MediaMime): string {
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "webp";
  const base = typeof raw === "string" ? raw.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "").trim().slice(0, 120) : "";
  if (!base) return `image.${ext}`;
  return /\.[A-Za-z0-9]{2,5}$/.test(base) ? base : `${base}.${ext}`;
}

const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message, details: {} } });

async function sendBytes(db: Db, id: string, reply: FastifyReply) {
  if (!MEDIA_ID.test(id)) return fail(reply, 404, "not_found", "Image not found.");
  const row = (await db.prepare("SELECT mime, data FROM media_asset WHERE id = ?").get(id)) as
    | { mime: string; data: Buffer | Uint8Array | ArrayBuffer }
    | undefined;
  if (!row) return fail(reply, 404, "not_found", "Image not found.");
  const data = Buffer.isBuffer(row.data)
    ? row.data
    : row.data instanceof ArrayBuffer
      ? Buffer.from(row.data)
      : Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
  return reply
    .code(200)
    .header("Content-Type", row.mime)
    .header("X-Content-Type-Options", "nosniff")
    // An asset's bytes never change (a new upload gets a new id).
    .header("Cache-Control", "private, max-age=31536000, immutable")
    .send(data);
}

export const mediaRoutes: FastifyPluginAsync = async (app) => {
  // POST /media { filename?, dataBase64 } -> 201 { id, mime, size, filename, url }
  app.post("/media", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    await requireOperatorSession(request, reply);
    const body = (request.body ?? {}) as { filename?: unknown; dataBase64?: unknown };
    let b64 = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
    // Accept a data URL as well as bare base64.
    const comma = b64.startsWith("data:") ? b64.indexOf(",") : -1;
    if (comma >= 0) b64 = b64.slice(comma + 1);
    if (!b64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) {
      return fail(reply, 400, "validation", "Choose a JPEG, PNG or WebP image.");
    }
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length === 0) return fail(reply, 400, "validation", "The image is empty.");
    if (bytes.length > MEDIA_MAX_BYTES) {
      return fail(reply, 413, "too_large", "Images can be at most 5 MB. Resize or compress it and try again.");
    }
    const mime = sniffImageMime(bytes);
    if (!mime) return fail(reply, 415, "unsupported_type", "Only JPEG, PNG and WebP images can be sent.");

    const db = app.db;
    const hash = createHash("sha256").update(bytes).digest("hex");
    // The same picture uploaded again reuses the stored copy.
    const existing = (await db
      .prepare("SELECT id, mime, size, filename FROM media_asset WHERE sha256 = ? AND size = ? LIMIT 1")
      .get(hash, bytes.length)) as MediaMeta | undefined;
    if (existing) return reply.code(200).send(mediaToApi(existing));

    const meta: MediaMeta = { id: generateUlid("med"), mime, size: bytes.length, filename: cleanFilename(body.filename, mime) };
    await db
      .prepare("INSERT INTO media_asset (id, mime, size, sha256, filename, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(meta.id, meta.mime, meta.size, hash, meta.filename, bytes, Date.now());
    return reply.code(201).send(mediaToApi(meta));
  });

  // GET /media/:mediaId — for the operator's browser
  app.get("/media/:mediaId", async (request, reply) => {
    await requireOperatorSession(request, reply);
    return sendBytes(app.db, (request.params as { mediaId: string }).mediaId, reply);
  });

  // GET /extension/media/:mediaId — for the paired extension (Bearer device token)
  app.get("/extension/media/:mediaId", async (request, reply) => {
    await requireExtensionDevice(request, reply);
    return sendBytes(app.db, (request.params as { mediaId: string }).mediaId, reply);
  });
};
