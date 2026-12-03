import { describe, it, expect } from "vitest";
import { inboundGate, InboundBuffer, BRIDGE_WARMUP_MS, BRIDGE_MAX_MESSAGE_AGE_MS } from "@leaddesk/shared";

describe("page-bridge inbound gate (Phase 1)", () => {
  const ready = 1_000_000;
  it("buffers (not drops) messages in the warm-up window or while SYNCING", () => {
    expect(inboundGate({ nowMs: ready + 1000, waTimestampMs: ready + 900, readyAtMs: ready, streamMode: "MAIN" })).toBe("buffer");
    expect(inboundGate({ nowMs: ready + BRIDGE_WARMUP_MS + 1, waTimestampMs: ready, readyAtMs: ready, streamMode: "SYNCING" })).toBe("buffer");
  });
  it("emits messages older than 120s once warm (they used to be dropped)", () => {
    const now = ready + BRIDGE_WARMUP_MS + 1;
    expect(inboundGate({ nowMs: now, waTimestampMs: now - 10 * 60_000, readyAtMs: ready, streamMode: "MAIN" })).toBe("emit");
  });
  it("drops only messages older than the bridge window", () => {
    const now = ready + BRIDGE_WARMUP_MS + 1;
    expect(inboundGate({ nowMs: now, waTimestampMs: now - BRIDGE_MAX_MESSAGE_AGE_MS - 1, readyAtMs: ready, streamMode: "MAIN" })).toBe("drop");
  });
  it("buffer de-duplicates by id, keeps order and caps size", () => {
    const b = new InboundBuffer<{ waMessageId: string; n: number }>(3);
    b.add({ waMessageId: "a", n: 1 });
    b.add({ waMessageId: "a", n: 2 });
    b.add({ waMessageId: "b", n: 3 });
    b.add({ waMessageId: "c", n: 4 });
    b.add({ waMessageId: "d", n: 5 });
    expect(b.size).toBe(3);
    expect(b.drain().map((x) => x.waMessageId)).toEqual(["b", "c", "d"]);
    expect(b.size).toBe(0);
  });
});
