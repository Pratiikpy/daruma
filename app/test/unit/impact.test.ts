// The price impact shown before Close is the move in the asset's price in the quote token, whichever side of the pool
// the asset sits: a sale never reads as a rise of more than the price itself.
import { describe, expect, it } from "vitest";
import { priceImpactBps } from "../../src/lib/desk/impact";

const Q96 = 2n ** 96n;

describe("the price impact of a sale", () => {
  it("is the move in the asset's price when the asset is token0", () => {
    // pool price (token1 per token0) falls from 1 to 0.81: the asset (token0) fell 19%
    expect(priceImpactBps(Q96, (Q96 * 9n) / 10n, true)).toBe(1_900);
  });

  it("is the move in the asset's price when the asset is token1, its price the inverse of the pool's", () => {
    // pool price rises from 1 to 1.21 as token1 is sold into it: the asset (token1) is worth 1/1.21 = 0.826, down 17.36%
    expect(priceImpactBps(Q96, (Q96 * 11n) / 10n, false)).toBe(1_735);
    // a sale can at most take the price to zero: never more than 100%
    expect(priceImpactBps(Q96, Q96 * 1_000n, false)).toBeLessThanOrEqual(10_000);
  });

  it("is zero for no move and unknown for no price", () => {
    expect(priceImpactBps(Q96, Q96, true)).toBe(0);
    expect(priceImpactBps(0n, Q96, true)).toBeNull();
  });
});
