// Quotes from HSKSwap's QuoterV2 at one pinned block: every candidate route quoted in one Multicall3 batch, each
// failure kept apart, the best route chosen by amount, the price impact measured against the first pool's mid price at
// the same block. The quoter simulates the real swap through the real pools, so its answer is what the router would
// do at that block; the gateway never quotes from a local model of the pool (Gateway's weakness 8.1).
import type { Address } from "viem";
import { quoterV2Abi } from "../chain/abis.js";
import type { BlockRef, ChainClient } from "../chain/client.js";
import type { PoolState } from "../reads/pools.js";
import { atMidPrice, encodePath, feeBps, impactBps, type Hop } from "./maths.js";

export type TradeType = "EXACT_INPUT" | "EXACT_OUTPUT";

export interface Route {
  /** The pools in order from input to output. */
  readonly pools: readonly {
    readonly pool: Address;
    readonly tokenIn: Address;
    readonly tokenOut: Address;
    readonly fee: number;
  }[];
}

export interface RouteQuote {
  readonly route: Route;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly sqrtPriceX96After: readonly bigint[];
  readonly initializedTicksCrossed: readonly number[];
  readonly gasEstimate: bigint;
}

export interface QuoteFailure {
  readonly route: Route;
  readonly reason: string;
}

export interface DirectQuote {
  readonly block: BlockRef;
  readonly tradeType: TradeType;
  readonly best: RouteQuote | null;
  readonly alternatives: readonly RouteQuote[];
  readonly failures: readonly QuoteFailure[];
}

/**
 * Every route from `tokenIn` to `tokenOut` through `pools`: each pool joining them directly, and, when `maxHops` is 2,
 * each pair of pools through one middle token. Pools are taken as read at one block.
 */
export function candidateRoutes(
  pools: readonly PoolState[],
  tokenIn: Address,
  tokenOut: Address,
  maxHops: 1 | 2,
): Route[] {
  const eq = (x: Address, y: Address): boolean => x.toLowerCase() === y.toLowerCase();
  const other = (p: PoolState, t: Address): Address | null =>
    eq(p.token0, t) ? p.token1 : eq(p.token1, t) ? p.token0 : null;
  const usable = pools.filter((p) => p.liquidity > 0n);
  const routes: Route[] = [];
  for (const p of usable) {
    if (eq(other(p, tokenIn) ?? "0x0", tokenOut)) {
      routes.push({ pools: [{ pool: p.address, tokenIn, tokenOut, fee: p.fee }] });
    }
  }
  if (maxHops === 2) {
    for (const a of usable) {
      const middle = other(a, tokenIn);
      if (middle === null || eq(middle, tokenOut)) continue;
      for (const b of usable) {
        if (b.address === a.address) continue;
        if (eq(other(b, middle) ?? "0x0", tokenOut)) {
          routes.push({
            pools: [
              { pool: a.address, tokenIn, tokenOut: middle, fee: a.fee },
              { pool: b.address, tokenIn: middle, tokenOut, fee: b.fee },
            ],
          });
        }
      }
    }
  }
  return routes;
}

/** How many quotes go in one multicall: QuoterV2 calls are heavy, and the RPC caps `eth_call` gas. */
const QUOTES_PER_BATCH = 10;

/** Quote every route at `pin` and pick the best: most out for an exact input, least in for an exact output. */
export async function quoteRoutes(
  client: ChainClient,
  pin: BlockRef,
  routes: readonly Route[],
  tradeType: TradeType,
  amount: bigint,
): Promise<DirectQuote> {
  if (amount <= 0n) throw new Error("INVALID_PARAMS: the amount to quote is positive");
  const quotes: RouteQuote[] = [];
  const failures: QuoteFailure[] = [];
  for (let start = 0; start < routes.length; start += QUOTES_PER_BATCH) {
    const batch = routes.slice(start, start + QUOTES_PER_BATCH);
    const results = await client.public.multicall({
      blockNumber: pin.number,
      allowFailure: true,
      contracts: batch.map((r) => quoteCall(client.net.contracts.quoterV2, r, tradeType, amount)),
    });
    results.forEach((res, i) => {
      const route = batch[i] as Route;
      if (res.status !== "success") {
        failures.push({
          route,
          reason: res.error instanceof Error ? (res.error.message.split("\n")[0] ?? "") : "reverted",
        });
        return;
      }
      quotes.push(toRouteQuote(route, tradeType, amount, res.result));
    });
  }
  const sorted = [...quotes].sort((x, y) =>
    tradeType === "EXACT_INPUT"
      ? x.amountOut === y.amountOut
        ? 0
        : x.amountOut > y.amountOut
          ? -1
          : 1
      : x.amountIn === y.amountIn
        ? 0
        : x.amountIn < y.amountIn
          ? -1
          : 1,
  );
  return { block: pin, tradeType, best: sorted[0] ?? null, alternatives: sorted.slice(1), failures };
}

function hopsOf(route: Route): Hop[] {
  return route.pools.map((p) => ({ tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee }));
}

function quoteCall(quoter: Address, route: Route, tradeType: TradeType, amount: bigint) {
  const single = route.pools.length === 1 ? (route.pools[0] as Route["pools"][number]) : null;
  if (single !== null && tradeType === "EXACT_INPUT") {
    return {
      address: quoter,
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn: single.tokenIn,
          tokenOut: single.tokenOut,
          amountIn: amount,
          fee: single.fee,
          sqrtPriceLimitX96: 0n,
        },
      ],
    } as const;
  }
  if (single !== null) {
    return {
      address: quoter,
      abi: quoterV2Abi,
      functionName: "quoteExactOutputSingle",
      args: [{ tokenIn: single.tokenIn, tokenOut: single.tokenOut, amount, fee: single.fee, sqrtPriceLimitX96: 0n }],
    } as const;
  }
  if (tradeType === "EXACT_INPUT") {
    return {
      address: quoter,
      abi: quoterV2Abi,
      functionName: "quoteExactInput",
      args: [encodePath(hopsOf(route)), amount],
    } as const;
  }
  return {
    address: quoter,
    abi: quoterV2Abi,
    functionName: "quoteExactOutput",
    args: [encodePath(hopsOf(route), true), amount],
  } as const;
}

function toRouteQuote(route: Route, tradeType: TradeType, amount: bigint, result: unknown): RouteQuote {
  const r = result as readonly [bigint, bigint | readonly bigint[], number | readonly number[], bigint];
  const other = r[0];
  const after = Array.isArray(r[1]) ? (r[1] as readonly bigint[]) : [r[1] as bigint];
  const crossed = Array.isArray(r[2]) ? (r[2] as readonly number[]) : [r[2] as number];
  return {
    route,
    amountIn: tradeType === "EXACT_INPUT" ? amount : other,
    amountOut: tradeType === "EXACT_INPUT" ? other : amount,
    sqrtPriceX96After: after,
    initializedTicksCrossed: crossed,
    gasEstimate: r[3],
  };
}

/**
 * The impact of a single-pool quote against that pool's mid price at the same block, fee included, with the fee
 * shown apart. Multi-hop routes chain the mid prices of each pool.
 */
export function priceImpact(
  quote: RouteQuote,
  poolsAtPin: readonly PoolState[],
): { impactBps: bigint; feeBps: number; midOut: bigint } {
  let mid = quote.amountIn;
  let fee = 0;
  for (const hop of quote.route.pools) {
    const p = poolsAtPin.find((x) => x.address.toLowerCase() === hop.pool.toLowerCase());
    if (p === undefined) throw new Error(`pool ${hop.pool} was not read at the quote's block`);
    const zeroForOne = p.token0.toLowerCase() === hop.tokenIn.toLowerCase();
    mid = atMidPrice(mid, p.sqrtPriceX96, zeroForOne);
    fee += feeBps(hop.fee);
  }
  return { impactBps: impactBps(mid, quote.amountOut), feeBps: fee, midOut: mid };
}
