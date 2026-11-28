import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { candidateRoutes } from "../../src/quote/direct.js";
import { atMidPrice, encodePath, impactBps, maximumIn, minimumOut, quoteTtlBlocks } from "../../src/quote/maths.js";
import type { PoolState } from "../../src/reads/pools.js";
import { liquidityRanges, wordOf } from "../../src/reads/depth.js";
import { baseFeeAfter, clampTip } from "../../src/reads/gas.js";
import { meanTickFromCumulatives } from "../../src/reads/twap.js";
import { isRangeError } from "../../src/discovery/pools.js";
import { blockTimeStats, computePoolAddress } from "../../src/startup/verify.js";
import { codeOf, errorEnvelope, statusOf, toJson } from "../../src/http/errors.js";

// The same table is asserted against the vault's Solidity library in contracts/test/TwapVectors.t.sol.
export const TWAP_VECTORS: readonly [bigint, bigint, number, number][] = [
  [0n, 600n, 300, 2],
  [0n, -600n, 300, -2],
  [0n, -601n, 300, -3],
  [0n, -599n, 300, -2],
  [0n, 599n, 300, 1],
  [1_000n, 1_000n, 300, 0],
  [-12_000_000n, -12_000_001n, 300, -1],
  [5n, -7n, 2, -6],
  [-887_272n * 300n, 0n, 300, 887_272],
];

describe("TWAP rounding", () => {
  it.each(TWAP_VECTORS)("cumulatives %s to %s over %s s give %s", (older, newer, window, expected) => {
    expect(meanTickFromCumulatives(older, newer, window)).toBe(expected);
  });

  it("refuses a window that is not a positive whole number", () => {
    expect(() => meanTickFromCumulatives(0n, 1n, 0)).toThrow();
    expect(() => meanTickFromCumulatives(0n, 1n, 1.5)).toThrow();
  });
});

describe("prices and limits", () => {
  const Q96 = 1n << 96n;
  it("converts at the mid price both ways", () => {
    // sqrt price 2 * 2^96: token1 per token0 is 4
    expect(atMidPrice(10n, 2n * Q96, true)).toBe(40n);
    expect(atMidPrice(40n, 2n * Q96, false)).toBe(10n);
    expect(() => atMidPrice(-1n, Q96, true)).toThrow();
  });

  it("measures impact fee included, rounded up, never as a gain", () => {
    expect(impactBps(10_000n, 9_970n)).toBe(30n);
    expect(impactBps(3n, 2n)).toBe(3334n);
    expect(impactBps(100n, 101n)).toBe(0n);
    expect(impactBps(0n, 5n)).toBe(0n);
  });

  it("rounds the minimum out down and the maximum in up", () => {
    expect(minimumOut(10_001n, 50)).toBe(9_950n);
    expect(maximumIn(10_001n, 50)).toBe(10_052n);
    expect(minimumOut(123n, 0)).toBe(123n);
    expect(() => minimumOut(1n, 10_000)).toThrow();
    expect(() => maximumIn(1n, -1)).toThrow();
  });

  it("keeps a quote 12 seconds, at least two blocks", () => {
    expect(quoteTtlBlocks(2000)).toBe(6);
    expect(quoteTtlBlocks(20_000)).toBe(2);
    expect(() => quoteTtlBlocks(0)).toThrow();
  });
});

describe("paths", () => {
  const A = getAddress("0x1111111111111111111111111111111111111111");
  const B = getAddress("0x2222222222222222222222222222222222222222");
  const C = getAddress("0x3333333333333333333333333333333333333333");
  it("encodes token, fee, token as Uniswap does, reversed for exact output", () => {
    const hops = [
      { tokenIn: A, tokenOut: B, fee: 3000 },
      { tokenIn: B, tokenOut: C, fee: 500 },
    ];
    expect(encodePath(hops)).toBe(`0x${"11".repeat(20)}000bb8${"22".repeat(20)}0001f4${"33".repeat(20)}`);
    expect(encodePath(hops, true)).toBe(`0x${"33".repeat(20)}0001f4${"22".repeat(20)}000bb8${"11".repeat(20)}`);
  });

  it("refuses hops that do not join", () => {
    expect(() =>
      encodePath([
        { tokenIn: A, tokenOut: B, fee: 3000 },
        { tokenIn: C, tokenOut: A, fee: 3000 },
      ]),
    ).toThrow();
    expect(() => encodePath([])).toThrow();
  });

  const pool = (address: string, token0: string, token1: string, liquidity = 1n): PoolState => ({
    address: getAddress(address),
    token0: getAddress(token0),
    token1: getAddress(token1),
    fee: 3000,
    tickSpacing: 60,
    sqrtPriceX96: 1n << 96n,
    tick: 0,
    observationIndex: 0,
    observationCardinality: 240,
    observationCardinalityNext: 240,
    unlocked: true,
    liquidity,
    balance0: 1n,
    balance1: 1n,
  });

  it("finds direct routes and two-hop routes through a middle token, skipping empty pools", () => {
    const pools = [
      pool("0xaaaa000000000000000000000000000000000001", A, B),
      pool("0xaaaa000000000000000000000000000000000002", B, C),
      pool("0xaaaa000000000000000000000000000000000003", A, C, 0n),
    ];
    expect(candidateRoutes(pools, A, C, 1)).toEqual([]);
    const two = candidateRoutes(pools, A, C, 2);
    expect(two).toHaveLength(1);
    expect(two[0]?.pools.map((p) => p.tokenOut)).toEqual([B, C]);
    expect(candidateRoutes(pools, B, A, 1)).toHaveLength(1);
  });
});

describe("depth", () => {
  it("finds the bitmap word as Uniswap compresses ticks", () => {
    expect(wordOf(0, 60)).toBe(0);
    expect(wordOf(15_360, 60)).toBe(1);
    expect(wordOf(-1, 60)).toBe(-1);
    expect(wordOf(-15_360, 60)).toBe(-1);
    expect(wordOf(-15_361, 60)).toBe(-2);
  });

  it("walks liquidity outward from the current range", () => {
    const ticks = [
      { tick: -120, liquidityNet: 100n, liquidityGross: 100n },
      { tick: -60, liquidityNet: 50n, liquidityGross: 50n },
      { tick: 60, liquidityNet: -50n, liquidityGross: 50n },
      { tick: 120, liquidityNet: -100n, liquidityGross: 100n },
    ];
    expect(liquidityRanges(ticks, 0, 150n)).toEqual([
      { lowerTick: -120, upperTick: -60, liquidity: 100n },
      { lowerTick: -60, upperTick: 60, liquidity: 150n },
      { lowerTick: 60, upperTick: 120, liquidity: 100n },
    ]);
  });
});

describe("gas", () => {
  it("grows the base fee by an eighth a block, rounded up", () => {
    expect(baseFeeAfter(800n, 1)).toBe(900n);
    // 500 gwei x (9/8)^6 = 1,013,643,264,770.5 exactly; each step rounds up, so 1,013,643,264,773
    expect(baseFeeAfter(500_000_000_000n, 6)).toBe(1_013_643_264_773n);
    expect(baseFeeAfter(7n, 0)).toBe(7n);
  });

  it("keeps the tip between 1 wei and 2 gwei", () => {
    expect(clampTip(0n)).toBe(1n);
    expect(clampTip(5n)).toBe(5n);
    expect(clampTip(10n ** 12n)).toBe(2_000_000_000n);
  });
});

describe("startup", () => {
  it("computes HSKSwap's WHSK/USDT pool address from the factory, tokens and fee", () => {
    const pool = computePoolAddress(
      getAddress("0x972cA9D1662F5e029cD18327D29026532E84c742"),
      getAddress("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"),
      getAddress("0xB210D2120d57b758EE163cFfb43e73728c471Cf1"),
      3000,
    );
    expect(pool).toBe(getAddress("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"));
  });

  it("measures block time from consecutive timestamps", () => {
    expect(blockTimeStats([10n, 12n, 14n, 16n, 20n])).toEqual({ mean: 2500, median: 2000, p95: 4000, samples: 4 });
    // one long gap moves the mean, not the median
    expect(blockTimeStats([0n, 2n, 4n, 6n, 3_606n]).median).toBe(2000);
    expect(() => blockTimeStats([1n])).toThrow();
  });

  it("knows HSK Chain's range refusal when it sees it", () => {
    expect(isRangeError(new Error("block range too large"))).toBe(true);
    expect(isRangeError(new Error("execution reverted"))).toBe(false);
  });
});

describe("errors", () => {
  it("reads a code from a message, maps it to a status, and hides internals", () => {
    expect(codeOf("NO_ROUTE_FOUND: nothing")).toBe("NO_ROUTE_FOUND");
    expect(codeOf("something broke")).toBeNull();
    expect(statusOf("RPC_UNAVAILABLE")).toBe(503);
    const env = errorEnvelope(null, "TypeError: x is undefined at line 3", 177, "r1");
    expect(env.error.code).toBe("INTERNAL");
    expect(env.error.message).toBe("internal error");
    expect(errorEnvelope(null, "QUOTE_DISAGREEMENT: differ", 133, "r2").error).toMatchObject({
      code: "QUOTE_DISAGREEMENT",
      message: "differ",
      retryable: false,
    });
  });

  it("turns every bigint into a decimal string, deeply", () => {
    expect(toJson({ a: 1n, b: [2n, { c: 3n }], d: "x", e: null })).toEqual({
      a: "1",
      b: ["2", { c: "3" }],
      d: "x",
      e: null,
    });
  });
});
