// One freshness rule for the live card, the strip and the queued changes (F2).
import { describe, expect, it } from "vitest";
import { isFresh, STALE_AFTER_S } from "../../src/lib/fresh";

describe("a reading is fresh", () => {
  const card = { blockTime: 1_000 };
  it("only with a card, a live stream, no error and a recent block", () => {
    expect(isFresh(card, "live", null, 1_000 + STALE_AFTER_S)).toBe(true);
    expect(isFresh(card, "live", null, 1_001 + STALE_AFTER_S)).toBe(false);
    expect(isFresh(null, "live", null, 1_000)).toBe(false);
    expect(isFresh(card, "connecting", null, 1_000)).toBe(false);
    expect(isFresh(card, "live", "RPC_BUSY", 1_000)).toBe(false);
  });
});
