// Initialised ticks around the current price, read through HSKSwap's TickLens, and the active liquidity in each range
// between them: the shape of the book a swap walks through.
import type { Address } from "viem";
import { tickLensAbi } from "../chain/abis.js";
import type { BlockRef, ChainClient } from "../chain/client.js";

export interface PopulatedTick {
  readonly tick: number;
  readonly liquidityNet: bigint;
  readonly liquidityGross: bigint;
}

export interface LiquidityRange {
  /** The range `[lowerTick, upperTick)` and the liquidity active inside it. */
  readonly lowerTick: number;
  readonly upperTick: number;
  readonly liquidity: bigint;
}

/** The bitmap word a tick's initialised flag lives in: `floor(tick / spacing) >> 8`, as Uniswap's TickBitmap does. */
export function wordOf(tick: number, tickSpacing: number): number {
  const compressed = Math.floor(tick / tickSpacing);
  return compressed >> 8;
}

/**
 * The active liquidity in each range between consecutive initialised ticks, walking outward from the current tick
 * where the pool's own `liquidity()` is known. Crossing a tick upward adds its `liquidityNet`; downward removes it.
 */
export function liquidityRanges(
  ticks: readonly PopulatedTick[],
  currentTick: number,
  currentLiquidity: bigint,
): LiquidityRange[] {
  const sorted = [...ticks].sort((x, y) => x.tick - y.tick);
  const above = sorted.filter((t) => t.tick > currentTick);
  const below = sorted.filter((t) => t.tick <= currentTick).reverse();
  const ranges: LiquidityRange[] = [];
  const first = below[0];
  const next = above[0];
  if (first !== undefined && next !== undefined) {
    ranges.push({ lowerTick: first.tick, upperTick: next.tick, liquidity: currentLiquidity });
  }
  // upward: crossing a tick adds its net liquidity to the range above it
  let liquidity = currentLiquidity;
  for (let i = 0; i + 1 < above.length; i++) {
    const t = above[i] as PopulatedTick;
    liquidity += t.liquidityNet;
    ranges.push({ lowerTick: t.tick, upperTick: (above[i + 1] as PopulatedTick).tick, liquidity });
  }
  // downward: crossing a tick removes its net liquidity from the range below it
  liquidity = currentLiquidity;
  for (let i = 0; i + 1 < below.length; i++) {
    const t = below[i] as PopulatedTick;
    liquidity -= t.liquidityNet;
    ranges.push({ lowerTick: (below[i + 1] as PopulatedTick).tick, upperTick: t.tick, liquidity });
  }
  return ranges.sort((x, y) => x.lowerTick - y.lowerTick);
}

/** Initialised ticks in the `wordsEachSide` bitmap words either side of the current tick's word, at `pin`. */
export async function readDepth(
  client: ChainClient,
  pin: BlockRef,
  pool: Address,
  currentTick: number,
  tickSpacing: number,
  wordsEachSide = 2,
): Promise<PopulatedTick[]> {
  const center = wordOf(currentTick, tickSpacing);
  const words: number[] = [];
  for (let w = center - wordsEachSide; w <= center + wordsEachSide; w++) words.push(w);
  const results = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: false,
    contracts: words.map(
      (w) =>
        ({
          address: client.net.contracts.tickLens,
          abi: tickLensAbi,
          functionName: "getPopulatedTicksInWord",
          args: [pool, w],
        }) as const,
    ),
  });
  const ticks: PopulatedTick[] = [];
  for (const word of results) {
    for (const t of word as readonly { tick: number; liquidityNet: bigint; liquidityGross: bigint }[]) {
      ticks.push({ tick: t.tick, liquidityNet: t.liquidityNet, liquidityGross: t.liquidityGross });
    }
  }
  return ticks.sort((x, y) => x.tick - y.tick);
}
