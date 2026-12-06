// N16: WhatsApp keeps a base64 thumbnail in msg.body for photos / stickers, so a photo used to be
// logged as a wall of "/9j/4AAQSkZJRg..." text. These helpers turn media into a short readable
// placeholder ("📷 Photo" + caption) and spot base64 that already got stored.
// N17: describeWaMessage also reads fromMe from msg.id.fromMe (msg.fromMe can be undefined).

export const MAX_MESSAGE_BODY = 4096;

export const MEDIA_LABELS: Record<string, string> = {
  image: "📷 Photo",
  video: "🎥 Video",
  gif: "🎞️ GIF",
  ptt: "🎤 Voice message",
  ptv: "🎥 Video message",
  audio: "🎵 Audio",
  document: "📄 Document",
  sticker: "🏷️ Sticker",
  location: "📍 Location",
  vcard: "👤 Contact card",
  multi_vcard: "👤 Contact cards",
  poll_creation: "📊 Poll",
  media: "📎 Attachment",
};

/** Message types that are not a customer message at all (system notices, deletes, reactions). */
const SILENT_TYPES = new Set([
  "e2e_notification",
  "notification",
  "notification_template",
  "gp2",
  "call_log",
  "protocol",
  "revoked",
  "ciphertext",
  "reaction",
  "keep_in_chat",
  "pin_message",
  "broadcast_notification",
]);

export function mediaLabel(type: string | null | undefined): string {
  return (type && MEDIA_LABELS[type]) || MEDIA_LABELS["media"]!;
}

export function clampBody(text: string, max = MAX_MESSAGE_BODY): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

export function mediaPlaceholder(type: string | null | undefined, caption?: string | null): string {
  const c = typeof caption === "string" ? caption.trim() : "";
  const label = mediaLabel(type);
  return clampBody(c && !looksLikeBase64Media(c) ? `${label} ${c}` : label);
}

const BASE64_ONLY = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Returns a media type guess when the text is (the start of) a base64 file or data: URL,
 * otherwise null. Normal text, links and long words do not match.
 */
export function looksLikeBase64Media(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const s = text.trim();
  if (s.length < 16) return null;
  const dataUrl = /^data:([a-z]+)\/[\w.+-]+;base64,/i.exec(s);
  if (dataUrl) {
    const kind = dataUrl[1]!.toLowerCase();
    return kind === "image" || kind === "video" || kind === "audio" ? kind : "document";
  }
  const head = s.slice(0, 64);
  if (!BASE64_ONLY.test(head.replace(/=+$/, ""))) return null;
  if (head.startsWith("/9j/") || head.startsWith("iVBORw0KGgo") || head.startsWith("R0lGOD") || head.startsWith("UklGR")) {
    return "image";
  }
  if (head.startsWith("JVBERi0")) return "document";
  // A long unbroken base64 run (no spaces) is never a human message.
  // ("hahahaha…" is not: real base64 mixes upper, lower case and digits).
  if (s.length >= 200 && !/\s/.test(s) && BASE64_ONLY.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)) {
    return "media";
  }
  return null;
}

export interface SanitizedBody {
  body: string;
  mediaType: string | null;
}

/**
 * Server-side guard: whatever the extension sent, never store base64 as a message body.
 * mediaType is the WhatsApp message type when known ("image", "sticker", ...; "chat" = text).
 */
export function sanitizeMessageBody(body: string | null | undefined, mediaType?: string | null): SanitizedBody {
  const text = typeof body === "string" ? body.trim() : "";
  const type = mediaType && mediaType !== "chat" ? mediaType : null;
  const guess = looksLikeBase64Media(text);
  if (guess) return { body: mediaPlaceholder(type ?? guess, null), mediaType: type ?? guess };
  if (type && text.length === 0) return { body: mediaPlaceholder(type, null), mediaType: type };
  return { body: clampBody(text), mediaType: type };
}

/** For showing rows that were stored before N16 (body may still be base64). */
export function displayMessageBody(body: string | null | undefined, mediaType?: string | null): string {
  const text = typeof body === "string" ? body : "";
  const guess = looksLikeBase64Media(text);
  if (guess) return mediaPlaceholder(mediaType && mediaType !== "chat" ? mediaType : guess, null);
  return text;
}

export interface DescribedWaMessage {
  fromMe: boolean;
  /** Text to log ("" = nothing to log). Never base64. */
  body: string;
  /** null for plain text, otherwise the WhatsApp type ("image", "sticker", ...). */
  mediaType: string | null;
}

/** True when WhatsApp says the operator's own account sent the message (any device). */
export function waMessageFromMe(msg: any): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.id && typeof msg.id === "object" && msg.id.fromMe === true) return true;
  if (msg.fromMe === true) return true;
  const serialized = typeof msg.id?._serialized === "string" ? msg.id._serialized : typeof msg.id === "string" ? msg.id : "";
  return serialized.startsWith("true_");
}

/** Turn a wa-js message model into what LeadDesk logs (used by the extension page bridge). */
export function describeWaMessage(msg: any): DescribedWaMessage {
  const fromMe = waMessageFromMe(msg);
  const type = typeof msg?.type === "string" && msg.type ? msg.type : "chat";
  const body = typeof msg?.body === "string" ? msg.body : "";
  const caption = typeof msg?.caption === "string" ? msg.caption : "";
  if (SILENT_TYPES.has(type)) return { fromMe, body: "", mediaType: null };
  if (MEDIA_LABELS[type]) {
    return { fromMe, body: mediaPlaceholder(type, caption), mediaType: type };
  }
  // Text (and button / list replies, which carry their text in body).
  const text = body.trim() || caption.trim();
  const guess = looksLikeBase64Media(text);
  if (guess) return { fromMe, body: mediaPlaceholder(guess, null), mediaType: guess };
  return { fromMe, body: clampBody(text), mediaType: null };
}
