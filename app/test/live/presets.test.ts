// PRODUCT 14 q6 against the chain: the depth the presets use matches HSKSwap's own QuoterV2 on testnet and on mainnet.
// Swapping the computed amount moves the pool's price by the ceiling, within a small tolerance (fee rounding and integer
// maths), while the pool stays in its current tick range; past it the vault's own impact cap is what rules.
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { depthFor, type PoolDepth } from "../../src/lib/limits/presets";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);
const SYMBOL_ABI = parseAbi(["function symbol() view returns (string)"]);
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

// from research/hsk/HSK_FACTS.md (verified on chain)
const NETS = [
  {
    name: "testnet",
    rpc: "https://testnet.hsk.xyz",
    quoter: "0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC" as Address,
    pool: "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab" as Address,
  },
  {
    name: "mainnet",
    rpc: "https://mainnet.hsk.xyz",
    quoter: "0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD" as Address,
    pool: "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC" as Address,
  },
];

describe.each(NETS)("the depth formula against QuoterV2 on $name", (n) => {
  it("moves the price by the ceiling it was computed for", async () => {
    const c = createPublicClient({ transport: http(n.rpc, { retryCount: 4 }) });
    const block = await c.getBlockNumber();
    const at = { address: n.pool, abi: POOL_ABI, blockNumber: block } as const;
    const [slot0, liquidity, fee, t0, t1] = await Promise.all([
      c.readContract({ ...at, functionName: "slot0" }),
      c.readContract({ ...at, functionName: "liquidity" }),
      c.readContract({ ...at, functionName: "fee" }),
      c.readContract({ ...at, functionName: "token0" }),
      c.readContract({ ...at, functionName: "token1" }),
    ]);
    const symbols = await Promise.all(
      [t0, t1].map((t) => c.readContract({ address: t, abi: SYMBOL_ABI, functionName: "symbol" })),
    );
    expect(symbols).toContain("USDT");
    const quoteIsToken0 = symbols[0] === "USDT";
    const pool: PoolDepth = { symbol: "WHSK", sqrtPriceX96: slot0[0], liquidity, fee, quoteIsToken0 };
    for (const bps of [10, 25]) {
      const amountIn = depthFor(pool, bps);
      const { result } = await c.simulateContract({
        address: n.quoter,
        abi: QUOTER_ABI,
        functionName: "quoteExactInputSingle",
        args: [
          {
            tokenIn: quoteIsToken0 ? t0 : t1,
            tokenOut: quoteIsToken0 ? t1 : t0,
            amountIn,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
        blockNumber: block,
      });
      const [, after, crossed] = result;
      // the asset's price in quote moves by (before/after)^2 when quote is token0, (after/before)^2 otherwise
      const r = quoteIsToken0 ? Number(slot0[0]) / Number(after) : Number(after) / Number(slot0[0]);
      const moved = (r * r - 1) * 10_000;
      if (crossed === 0) expect(Math.abs(moved - bps)).toBeLessThan(0.05);
      else expect(moved).toBeGreaterThan(0);
      console.info(`${n.name} ${bps} bps: ${amountIn} in, moved ${moved.toFixed(4)} bps, ticks crossed ${crossed}`);
    }
  }, 60_000);
});
