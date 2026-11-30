// The decision page's read within its deadline (F2): a slow chain is "pending", a refused one "failed", and asking again
// joins the read already on its way.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// imported once with the file (vi.mock is hoisted above it), not inside a test, where loading it ate the test's time
import { readOneDecisionWithin } from "../../src/server/proof";

describe("one decision read within the page's deadline", () => {
  it("is pending while the chain is slow, and the page asking again joins the same read", async () => {
    let calls = 0;
    const slow = { getBlockNumber: () => (calls++, new Promise(() => undefined)) };
    const vault = "0x00000000000000000000000000000000000000A1" as const;
    expect(await readOneDecisionWithin(slow as never, vault, 0, 30)).toEqual({ kind: "pending" });
    expect(await readOneDecisionWithin(slow as never, vault, 0, 30)).toEqual({ kind: "pending" });
    expect(calls).toBe(1);
  });

  it("says failed when the chain refuses", async () => {
    const refused = { getBlockNumber: () => Promise.reject(new Error("connection refused")) };
    expect(
      await readOneDecisionWithin(refused as never, "0x00000000000000000000000000000000000000A2", 0, 1_000),
    ).toEqual({
      kind: "failed",
    });
  });
});
