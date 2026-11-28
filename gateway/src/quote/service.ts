// One quote, end to end: pools read at a pinned block, every route quoted through QuoterV2 at that block, the price
// impact measured against the same block's mid price, the minimum out (or maximum in) rounded against the trader,
// and, when asked, HSKSwap's own router as a second opinion that must agree to the last unit on the pool it chose.
import { createHash } from "node:crypto";
import type { Address } from "viem";
import type { BlockRef, ChainClient } from "../chain/client.js";
import { readPools } from "../reads/pools.js";
import { candidateRoutes, priceImpact, quoteRoutes, type RouteQuote, type TradeType } from "./direct.js";
import { maximumIn, minimumOut, quoteTtlBlocks } from "./maths.js";
import type { SorRoute, SorTokens } from "./sor.js";

export class QuoteError extends Error {
  constructor(
    readonly code: "NO_ROUTE_FOUND" | "QUOTE_DISAGREEMENT" | "INVALID_PARAMS",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
  }
}

export interface QuoteRequest {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly tradeType: TradeType;
  readonly amount: bigint;
  readonly maxHops: 1 | 2;
  readonly slippageBps: number;
  /** `direct` quotes through QuoterV2 only; `both` adds the router's second opinion and refuses on disagreement. */
  readonly mode: "direct" | "both";
  /** Quote only through these pools (for example the ones a vault has listed); every known pool when absent. */
  readonly onlyPools?: readonly Address[];
}

export interface CrossCheck {
  /** null when the router was not asked, found no route, or did not answer in time. */
  readonly agreed: boolean | null;
  /** Why there is no verdict, when there is none. */
  readonly note: string | null;
  readonly sorBlock: string | null;
  readonly sorAmount: string | null;
  /** The direct quote of the router's own route, at the router's own block. */
  readonly directAtSorBlock: string | null;
  /** How the router's route compares with the gateway's best, in basis points of the amount (positive: router better). */
  readonly sorAdvantageBps: string | null;
}

export interface Quote {
  readonly quoteId: string;
  readonly block: BlockRef;
  readonly request: QuoteRequest;
  readonly best: RouteQuote;
  readonly alternatives: readonly RouteQuote[];
  readonly impactBps: bigint;
  readonly feeBps: number;
  readonly midOut: bigint;
  /** For an exact input: the least to accept. For an exact output: the most to pay. */
  readonly limit: bigint;
  readonly expiresAtBlock: bigint;
  readonly crossCheck: CrossCheck;
}

export interface QuoteDeps {
  readonly client: ChainClient;
  /** Every pool to consider: the configured ones and those discovery found. */
  readonly pools: () => readonly Address[];
  readonly decimals: (token: Address) => Promise<number>;
  readonly sor: ((tokens: SorTokens, tradeType: TradeType, amount: bigint) => Promise<SorRoute | null>) | null;
  readonly blockTimeMs: () => number;
  readonly sorTimeoutMs?: number;
}

function quoteIdOf(block: BlockRef, req: QuoteRequest, best: RouteQuote): string {
  const h = createHash("sha256");
  h.update(
    JSON.stringify({
      b: block.hash,
      r: { ...req, amount: req.amount.toString() },
      p: best.route.pools.map((x) => x.pool),
      i: best.amountIn.toString(),
      o: best.amountOut.toString(),
    }),
  );
  return `q_${h.digest("hex").slice(0, 24)}`;
}

export async function quote(deps: QuoteDeps, req: QuoteRequest, pinned?: BlockRef): Promise<Quote> {
  if (req.tokenIn.toLowerCase() === req.tokenOut.toLowerCase())
    throw new QuoteError("INVALID_PARAMS", "the two tokens are the same");
  if (req.amount <= 0n) throw new QuoteError("INVALID_PARAMS", "the amount is positive");
  const client = deps.client;
  const pin = pinned ?? (await client.head());
  const known = deps.pools();
  const universe =
    req.onlyPools === undefined
      ? known
      : known.filter((p) => req.onlyPools?.some((q) => q.toLowerCase() === p.toLowerCase()));
  if (req.onlyPools !== undefined && universe.length !== req.onlyPools.length) {
    throw new QuoteError("INVALID_PARAMS", "every pool named must be one the factory created");
  }
  const pools = await readPools(client, pin, universe);
  const routes = candidateRoutes(pools, req.tokenIn, req.tokenOut, req.maxHops);
  if (routes.length === 0) throw new QuoteError("NO_ROUTE_FOUND", "no pool with liquidity joins these tokens");
  const direct = await quoteRoutes(client, pin, routes, req.tradeType, req.amount);
  if (direct.best === null) {
    throw new QuoteError("NO_ROUTE_FOUND", "every route failed to quote", {
      failures: direct.failures.map((f) => f.reason),
    });
  }
  const best = direct.best;
  const impact = priceImpact(best, pools);
  const limit =
    req.tradeType === "EXACT_INPUT"
      ? minimumOut(best.amountOut, req.slippageBps)
      : maximumIn(best.amountIn, req.slippageBps);
  const crossCheck = req.mode === "both" ? await crossCheckWithSor(deps, req, best) : emptyCheck();
  return {
    quoteId: quoteIdOf(pin, req, best),
    block: pin,
    request: req,
    best,
    alternatives: direct.alternatives,
    impactBps: impact.impactBps,
    feeBps: impact.feeBps,
    midOut: impact.midOut,
    limit,
    expiresAtBlock: pin.number + BigInt(quoteTtlBlocks(deps.blockTimeMs())),
    crossCheck,
  };
}

function emptyCheck(note: string | null = null): CrossCheck {
  return { agreed: null, note, sorBlock: null, sorAmount: null, directAtSorBlock: null, sorAdvantageBps: null };
}

/** How long the router may take before the quote goes on without its opinion. */
export const SOR_TIMEOUT_MS = 30_000;

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The router proposes; the gateway re-quotes the router's own route directly at the router's own block. The two must
 * be equal to the last unit: both call the same quoter on the same pools at the same block, so any difference means
 * the router quoted something other than what it reports, and the quote is refused.
 */
async function crossCheckWithSor(deps: QuoteDeps, req: QuoteRequest, best: RouteQuote): Promise<CrossCheck> {
  if (deps.sor === null) return emptyCheck("router not configured");
  const [decIn, decOut] = await Promise.all([deps.decimals(req.tokenIn), deps.decimals(req.tokenOut)]);
  // the router is a second opinion: if it fails or is slow, the direct quote stands, flagged without a verdict
  // (research/harvest/CHAIN_LAYER_SPEC.md 6.3); only a router that answers and disagrees refuses the quote
  let sorRoute: SorRoute | null | "timeout";
  try {
    sorRoute = await withTimeout(
      deps.sor(
        { tokenIn: { address: req.tokenIn, decimals: decIn }, tokenOut: { address: req.tokenOut, decimals: decOut } },
        req.tradeType,
        req.amount,
      ),
      deps.sorTimeoutMs ?? SOR_TIMEOUT_MS,
    );
  } catch (error) {
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
    return emptyCheck(`router failed: ${message}`);
  }
  if (sorRoute === "timeout") return emptyCheck("router did not answer in time");
  if (sorRoute === null) return emptyCheck("router found no route");
  const sorBlock = await deps.client.block(sorRoute.blockNumber);
  let directTotal = 0n;
  for (const split of sorRoute.splits) {
    const q = await quoteRoutes(deps.client, sorBlock, [split.route], req.tradeType, split.amount);
    if (q.best === null) {
      throw new QuoteError("QUOTE_DISAGREEMENT", "the router's route does not quote directly", { route: split.route });
    }
    const amount = req.tradeType === "EXACT_INPUT" ? q.best.amountOut : q.best.amountIn;
    if (amount !== split.quote) {
      throw new QuoteError(
        "QUOTE_DISAGREEMENT",
        "the router and QuoterV2 disagree on the same route at the same block",
        {
          sor: split.quote.toString(),
          direct: amount.toString(),
          block: sorRoute.blockNumber.toString(),
        },
      );
    }
    directTotal += amount;
  }
  const ours = req.tradeType === "EXACT_INPUT" ? best.amountOut : best.amountIn;
  const advantage =
    ours === 0n
      ? 0n
      : req.tradeType === "EXACT_INPUT"
        ? ((sorRoute.quote - ours) * 10_000n) / ours
        : ((ours - sorRoute.quote) * 10_000n) / ours;
  return {
    agreed: directTotal === sorRoute.quote,
    note: null,
    sorBlock: sorRoute.blockNumber.toString(),
    sorAmount: sorRoute.quote.toString(),
    directAtSorBlock: directTotal.toString(),
    sorAdvantageBps: advantage.toString(),
  };
}
