/**
 * Page-bridge inbound gating (grok/bug-fixing Phase 1).
 *
 * Before: page-bridge.ts silently dropped every message seen in the first 15 s after WhatsApp
 * Web became ready, while it was SYNCING, or older than 120 s, so a STOP or a hot lead that
 * arrived while the laptop was closed never reached LeadDesk. Now such messages are buffered
 * and delivered once the bridge is warm (marked backfill), and only really old messages are
 * dropped. The server decides what late messages may trigger (never an AI reply).
 */
export const BRIDGE_WARMUP_MS = 15_000;
/** Messages older than this are not forwarded at all. The server keeps up to 7 days. */
export const BRIDGE_MAX_MESSAGE_AGE_MS = 24 * 3600_000;
/** Upper bound for messages held while warming up (oldest dropped first). */
export const BRIDGE_BUFFER_LIMIT = 500;
/** Unread backfill on startup: this many chats, this many recent messages each. */
export const BACKFILL_MAX_CHATS = 30;
export const BACKFILL_MESSAGES_PER_CHAT = 15;

export type GateDecision = "emit" | "buffer" | "drop";

export function inboundGate(args: {
  nowMs: number;
  waTimestampMs: number;
  readyAtMs: number;
  streamMode: string | null;
}): GateDecision {
  if (args.nowMs - args.waTimestampMs > BRIDGE_MAX_MESSAGE_AGE_MS) return "drop";
  if (args.nowMs - args.readyAtMs < BRIDGE_WARMUP_MS || args.streamMode === "SYNCING") return "buffer";
  return "emit";
}

/** Small FIFO keyed by waMessageId: re-adding the same message is a no-op. */
export class InboundBuffer<T extends { waMessageId: string }> {
  private items = new Map<string, T>();
  constructor(private readonly limit: number = BRIDGE_BUFFER_LIMIT) {}

  add(item: T): void {
    if (this.items.has(item.waMessageId)) return;
    this.items.set(item.waMessageId, item);
    while (this.items.size > this.limit) {
      const oldest = this.items.keys().next().value as string;
      this.items.delete(oldest);
    }
  }

  drain(): T[] {
    const out = [...this.items.values()];
    this.items.clear();
    return out;
  }

  get size(): number {
    return this.items.size;
  }
}
