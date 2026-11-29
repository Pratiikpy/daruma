// PRODUCT 4.4's "since start" and "max drawdown" tiles: time-weighted, so money the owner moves never reads as gain or
// loss; the drawdown is the deepest fall from a high of that growth; a figure needs two readings with money in.
import { describe, expect, it } from "vitest";
import { gridBlocks, performance, sampleBlocks, type Sample } from "../../src/lib/desk/performance";

const s = (block: number, value: number | null): Sample => ({
  block: BigInt(block),
  time: 1_800_000_000 + block,
  value: value === null ? null : BigInt(value),
});

describe("the desk's performance figures", () => {
  it("does not count a deposit or a withdrawal as performance", () => {
    // 100 in, grows to 110 (+10%), then 100 more is put in (210), then it grows 10% again (231)
    const p = performance(
      [s(1, 100), s(2, 110), s(3, 210), s(4, 231)],
      [
        { block: 1n, amount: 100n },
        { block: 3n, amount: 100n },
      ],
    );
    expect(p.returnBps).toBe(2_100); // 1.1 x 1.0 x 1.1 = 1.21
    expect(p.maxDrawdownBps).toBe(0);
    expect(p.netIn).toBe(200n);
    const out = performance([s(1, 200), s(2, 100)], [{ block: 2n, amount: -100n }]);
    expect(out.returnBps).toBe(0); // half taken out: no loss
  });

  it("finds the deepest fall from a high, and when it bottomed", () => {
    const p = performance([s(1, 100), s(2, 120), s(3, 90), s(4, 108), s(5, 130)], [{ block: 1n, amount: 100n }]);
    expect(p.maxDrawdownBps).toBe(2_500); // 120 to 90
    expect(p.troughTime).toBe(1_800_000_003);
    expect(p.returnBps).toBe(3_000);
  });

  it("skips readings that could not be valued and starts at the first with money in", () => {
    const p = performance([s(1, 0), s(2, null), s(3, 100), s(4, null), s(5, 95)], [{ block: 3n, amount: 100n }]);
    expect(p.returnBps).toBe(-500);
    expect(p.maxDrawdownBps).toBe(500);
    expect(p).toMatchObject({ used: 2, taken: 5, firstTime: 1_800_000_003 });
  });

  it("gives no figure from fewer than two readings", () => {
    expect(performance([s(1, 100)], [])).toMatchObject({ returnBps: null, maxDrawdownBps: null, used: 1 });
    expect(performance([], [])).toMatchObject({ returnBps: null, used: 0, taken: 0 });
  });

  it("keeps a fixed grid as the chain grows, so past readings are reused", () => {
    const a = gridBlocks(1_000n, 1_100n, 32);
    expect(a.length).toBeLessThanOrEqual(33);
    expect(a[0]).toBe(1_000n);
    expect(a.at(-1)).toBe(1_100n);
    const b = gridBlocks(1_000n, 1_101n, 32);
    // the same grid as before (perhaps one point longer), a new head
    expect(b.slice(0, a.length - 1)).toEqual(a.slice(0, -1));
    expect(gridBlocks(7n, 7n, 32)).toEqual([7n]);
    for (const head of [1_001n, 1_064n, 50_000n]) expect(gridBlocks(1_000n, head, 32).length).toBeLessThanOrEqual(33);
  });

  it("spaces its readings evenly and includes both ends", () => {
    expect(sampleBlocks(100n, 200n, 5)).toEqual([100n, 125n, 150n, 175n, 200n]);
    expect(sampleBlocks(100n, 101n, 48)).toEqual([100n, 101n]);
    expect(sampleBlocks(5n, 5n, 48)).toEqual([5n]);
  });
});
