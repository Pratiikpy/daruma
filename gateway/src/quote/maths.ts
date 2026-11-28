// Integer arithmetic for quotes: no floating point touches an amount (invariant I5).
import { encodePacked, type Address } from "viem";

const Q192 = 1n << 192n;
const BPS = 10_000n;

/**
 * What `amountIn` of one side of a pool is worth in the other at `sqrtPriceX96` (token1 per token0, Q64.96),
 * rounded down. `zeroForOne` is true when the input is token0.
 */
export function atMidPrice(amountIn: bigint, sqrtPriceX96: bigint, zeroForOne: boolean): bigint {
  if (amountIn < 0n || sqrtPriceX96 <= 0n) throw new Error("amounts are non-negative and a price is positive");
  const ratioX192 = sqrtPriceX96 * sqrtPriceX96;
  return zeroForOne ? (amountIn * ratioX192) / Q192 : (amountIn * Q192) / ratioX192;
}

/**
 * Price impact of a quote against the mid price, in basis points, with the pool's fee included: how much less the
 * trade receives than the same amount at the mid price would. Rounded up, against the trader. Zero or negative never
 * shown as a gain: a quote above mid (possible only within rounding) reports zero.
 */
export function impactBps(midOut: bigint, amountOut: bigint): bigint {
  if (midOut <= 0n) return 0n;
  if (amountOut >= midOut) return 0n;
  const shortfall = (midOut - amountOut) * BPS;
  return (shortfall + midOut - 1n) / midOut;
}

/** The least a trade may accept for a slippage allowance in basis points, rounded down: against the trader. */
export function minimumOut(amountOut: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("slippage is a whole number of basis points from 0 to 9,999");
  }
  return (amountOut * (BPS - BigInt(slippageBps))) / BPS;
}

/** The most an exact-output trade may pay for a slippage allowance, rounded up: against the trader. */
export function maximumIn(amountIn: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("slippage is a whole number of basis points from 0 to 9,999");
  }
  const scaled = amountIn * (BPS + BigInt(slippageBps));
  return (scaled + BPS - 1n) / BPS;
}

/** A pool fee in hundredths of a basis point (3000 = 0.30%) as basis points. */
export function feeBps(fee: number): number {
  return fee / 100;
}

export interface Hop {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly fee: number;
}

/**
 * A Uniswap V3 path: token, fee (3 bytes), token, ... For an exact-output quote the path runs from the output back to
 * the input, as the quoter and the router expect.
 */
export function encodePath(hops: readonly Hop[], exactOutput = false): `0x${string}` {
  if (hops.length === 0) throw new Error("a path has at least one hop");
  for (let i = 1; i < hops.length; i++) {
    if ((hops[i] as Hop).tokenIn.toLowerCase() !== (hops[i - 1] as Hop).tokenOut.toLowerCase()) {
      throw new Error("each hop must start where the previous one ended");
    }
  }
  const ordered = exactOutput
    ? [...hops].reverse().map((h) => ({ tokenIn: h.tokenOut, tokenOut: h.tokenIn, fee: h.fee }))
    : [...hops];
  const types: ("address" | "uint24")[] = ["address"];
  const values: (Address | number)[] = [(ordered[0] as Hop).tokenIn];
  for (const h of ordered) {
    types.push("uint24", "address");
    values.push(h.fee, h.tokenOut);
  }
  return encodePacked(types, values);
}

/** Blocks a quote stays valid: 12 seconds of blocks, at least 2 (research/harvest/CHAIN_LAYER_SPEC.md 6.1). */
export function quoteTtlBlocks(blockTimeMs: number): number {
  if (!(blockTimeMs > 0)) throw new Error("block time is positive");
  return Math.max(2, Math.ceil(12_000 / blockTimeMs));
}
