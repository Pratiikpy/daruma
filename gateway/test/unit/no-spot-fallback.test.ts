// F10, the gateway's half: no price is chosen for the caller when its source is missing. A quote is the QuoterV2's own
// simulation or an error, never a mid-price estimate; the router is a second opinion whose absence is said, not
// papered over; a pool with no price history has no TWAP and says so rather than handing back spot.
// The core's half is core/tests/test_no_spot_fallback.py; the app's is app/test/unit/no-spot-fallback.test.ts.
import { describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import type { ChainClient } from "../../src/chain/client.js";
import { readTwap } from "../../src/reads/twap.js";

const POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC" as Address;
const WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1" as Address;
const USDT = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029" as Address;
const PIN = { number: 100n, hash: `0x${"ab".repeat(32)}` as const, timestamp: 1_900_000_000n };

const mocks = vi.hoisted(() => ({
  quoteRoutes: vi.fn(),
  candidateRoutes: vi.fn(),
  priceImpact: vi.fn(),
}));
vi.mock("../../src/reads/pools.js", () => ({ readPools: vi.fn(async () => []) }));
vi.mock("../../src/quote/direct.js", () => ({
  candidateRoutes: mocks.candidateRoutes,
  quoteRoutes: mocks.quoteRoutes,
  priceImpact: mocks.priceImpact,
}));

const { quote, QuoteError } = await import("../../src/quote/service.js");

const route = { pools: [{ pool: POOL, tokenIn: USDT, tokenOut: WHSK, fee: 3_000 }] };
const best = {
  route,
  amountIn: 10_000_000n,
  amountOut: 125_000_000_000_000_000_000n,
  sqrtPriceX96After: [1n],
  initializedTicksCrossed: [0],
  gasEstimate: 80_000n,
};
const request = {
  tokenIn: USDT,
  tokenOut: WHSK,
  tradeType: "EXACT_INPUT" as const,
  amount: 10_000_000n,
  maxHops: 1 as const,
  slippageBps: 100,
  mode: "both" as const,
};

function deps(sor: Parameters<typeof quote>[0]["sor"], sorTimeoutMs?: number) {
  const client = { head: async () => PIN, block: async () => PIN } as unknown as ChainClient;
  return {
    client,
    pools: () => [POOL],
    decimals: async () => 18,
    sor,
    blockTimeMs: () => 2_000,
    ...(sorTimeoutMs === undefined ? {} : { sorTimeoutMs }),
  };
}

function quoterAnswers(): void {
  mocks.candidateRoutes.mockReturnValue([route]);
  mocks.quoteRoutes.mockResolvedValue({ block: PIN, tradeType: "EXACT_INPUT", best, alternatives: [], failures: [] });
  mocks.priceImpact.mockReturnValue({ impactBps: 12n, feeBps: 30, midOut: 126_000_000_000_000_000_000n });
}

describe("a quote is the quoter's simulation or an error", () => {
  it("is refused when the quoter fails on every route, with each reason, and is never estimated from the mid price", async () => {
    mocks.candidateRoutes.mockReturnValue([route]);
    mocks.quoteRoutes.mockResolvedValue({
      block: PIN,
      tradeType: "EXACT_INPUT",
      best: null,
      alternatives: [],
      failures: [{ route, reason: "execution reverted: SPL" }],
    });
    const failed = quote(deps(null), { ...request, mode: "direct" });
    await expect(failed).rejects.toBeInstanceOf(QuoteError);
    await expect(failed).rejects.toMatchObject({
      code: "NO_ROUTE_FOUND",
      details: { failures: ["execution reverted: SPL"] },
    });
    expect(mocks.priceImpact).not.toHaveBeenCalled();
  });

  it("is refused when no pool with liquidity joins the tokens", async () => {
    mocks.candidateRoutes.mockReturnValue([]);
    await expect(quote(deps(null), { ...request, mode: "direct" })).rejects.toMatchObject({ code: "NO_ROUTE_FOUND" });
  });
});

describe("the router is a second opinion, and its absence is said", () => {
  const cases: [string, Parameters<typeof deps>[0], number | undefined, RegExp][] = [
    ["not configured", null, undefined, /router not configured/],
    [
      "failing",
      async () => Promise.reject(new Error("subgraph down\nstack")),
      undefined,
      /router failed: subgraph down$/,
    ],
    ["finding no route", async () => null, undefined, /router found no route/],
    ["not answering in time", () => new Promise(() => undefined), 10, /did not answer in time/],
  ];
  for (const [name, sor, timeout, note] of cases) {
    it(`gives the direct quote with no verdict and the reason when the router is ${name}`, async () => {
      quoterAnswers();
      const q = await quote(deps(sor, timeout), request);
      expect(q.best.amountOut).toBe(best.amountOut);
      expect(q.crossCheck.agreed).toBeNull();
      expect(q.crossCheck.note).toMatch(note);
    });
  }
});

describe("a pool's TWAP", () => {
  const client = (observe: () => Promise<unknown>): ChainClient =>
    ({ public: { readContract: observe } }) as unknown as ChainClient;

  it("is unavailable, with the pool's own reason, when its history does not reach back that far", async () => {
    const r = await readTwap(
      client(() => Promise.reject(new Error("execution reverted: OLD\nat observe"))),
      PIN,
      POOL,
      1_800,
    );
    expect(r).toEqual({ ok: false, reason: "TWAP_UNAVAILABLE", detail: "execution reverted: OLD" });
  });

  it("is unavailable when the pool answers with fewer than two cumulatives", async () => {
    const r = await readTwap(
      client(async () => [[5n], [0n]]),
      PIN,
      POOL,
      1_800,
    );
    expect(r.ok).toBe(false);
  });

  it("is the mean of the cumulatives, and a flat pool's tick of zero is a price", async () => {
    const r = await readTwap(
      client(async () => [
        [1_000n, 1_000n],
        [0n, 0n],
      ]),
      PIN,
      POOL,
      1_800,
    );
    expect(r).toMatchObject({ ok: true, tick: 0, window: 1_800 });
  });
});
