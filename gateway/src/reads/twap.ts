// The time-weighted average tick from a pool's own observations, computed exactly as the vault's `Twap.sol` does,
// so the gateway and the contract can never disagree about a price the vault checks.
import type { Address } from "viem";
import { v3PoolAbi } from "../chain/abis.js";
import type { BlockRef, ChainClient } from "../chain/client.js";

/**
 * The mean tick from two tick cumulatives `window` seconds apart, rounded toward negative infinity, as Solidity's
 * `Twap.meanTick` does (truncating division, then one less when the delta is negative and does not divide evenly).
 */
export function meanTickFromCumulatives(cumulativeOlder: bigint, cumulativeNewer: bigint, window: number): number {
  if (!Number.isInteger(window) || window <= 0) throw new Error("a TWAP window is a positive whole number of seconds");
  const span = BigInt(window);
  const delta = cumulativeNewer - cumulativeOlder;
  // BigInt division truncates toward zero, as Solidity's does
  let tick = delta / span;
  if (delta < 0n && delta % span !== 0n) tick -= 1n;
  return Number(tick);
}

export type TwapResult =
  | { readonly ok: true; readonly tick: number; readonly window: number; readonly endSecondsAgo: number }
  | { readonly ok: false; readonly reason: "TWAP_UNAVAILABLE"; readonly detail: string };

/** The mean tick over `[endSecondsAgo + window, endSecondsAgo]` seconds before `pin`. */
export async function readTwap(
  client: ChainClient,
  pin: BlockRef,
  pool: Address,
  window: number,
  endSecondsAgo = 0,
): Promise<TwapResult> {
  try {
    const [cumulatives] = await client.public.readContract({
      address: pool,
      abi: v3PoolAbi,
      functionName: "observe",
      args: [[endSecondsAgo + window, endSecondsAgo]],
      blockNumber: pin.number,
    });
    const [older, newer] = cumulatives;
    if (older === undefined || newer === undefined) throw new Error("observe returned fewer than two cumulatives");
    return { ok: true, tick: meanTickFromCumulatives(older, newer, window), window, endSecondsAgo };
  } catch (error) {
    // the pool reverts with "OLD" when its history does not reach back that far
    return {
      ok: false,
      reason: "TWAP_UNAVAILABLE",
      detail: error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error),
    };
  }
}
