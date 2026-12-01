// F9: a decision's gas from its receipts, valued in the quote token, set against the trade (lib/gasCost.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHAINS } from "../../src/lib/chains";
import { cycleCost, GAS_SHARE_MAX_BPS, summarise, type PaidTx } from "../../src/lib/gasCost";

const Q96 = 1n << 96n;
// one WHSK (token0, 18 decimals) is 0.25 USDT (token1, 6 decimals): price = 0.25e6 / 1e18, sqrt in Q64.96
const sqrt = (num: bigint, den: bigint) => {
  // integer sqrt of num * 2^192 / den
  const target = (num << 192n) / den;
  let x = target;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + target / x) / 2n;
  }
  return x;
};
const PRICE = { sqrtPriceX96: sqrt(250_000n, 10n ** 18n), whskIsToken0: true };

const paid = new Map<string, PaidTx>([
  ["0xc1", { gasUsed: 60_000n, feeWei: 60_000n * 10n ** 9n }],
  ["0xr1", { gasUsed: 90_000n, feeWei: 90_000n * 10n ** 9n }],
  ["0xs1", { gasUsed: 300_000n, feeWei: 300_000n * 10n ** 9n }],
  ["0xe1", { gasUsed: 80_000n, feeWei: 80_000n * 10n ** 9n }],
]);

describe("what a decision cost", () => {
  it("adds the receipts of its four transactions and values the fee at the WHSK pool", () => {
    const c = cycleCost(4, ["0xC1", "0xr1", "0xs1", "0xe1"], paid, 20_000_000n, PRICE);
    expect(c.txs).toBe(4);
    expect(c.gasUsed).toBe(530_000n);
    expect(c.feeWei).toBe(530_000n * 10n ** 9n);
    // 0.00053 HSK at 0.25 USDT is 0.0001325 USDT: 132 units of 6 decimals (floored by the pool's conversion)
    expect(c.feeQuote).toBe(132n);
    // 132 of 20 USDT is 0.00066%: rounded up to 1 basis point, and marked as under one, which the card writes "< 0.01%"
    expect(c.shareBps).toBe(1);
    expect(c.shareUnderOneBps).toBe(true);
    expect(sqrt(1n, 1n)).toBe(Q96);
  });

  it("pays once for a transaction that carried two steps, and has no share for a refusal", () => {
    const c = cycleCost(5, ["0xc1", "0xr1", "0xr1", "0xe1"], paid, null, PRICE);
    expect(c.txs).toBe(3);
    expect(c.gasUsed).toBe(230_000n);
    expect(c.trade).toBe(false);
    expect(c.shareBps).toBeNull();
  });

  it("says nothing it cannot read: no price, no quote value; a missing receipt is an error", () => {
    const c = cycleCost(6, ["0xc1", "0xs1"], paid, 10n, null);
    expect(c.feeQuote).toBeNull();
    expect(c.shareBps).toBeNull();
    expect(() => cycleCost(7, ["0xzz"], paid, null, PRICE)).toThrow(/no receipt/);
  });

  it("summarises medians by kind and the worst share a trade's gas took", () => {
    const costs = [
      cycleCost(1, ["0xc1", "0xr1", "0xs1", "0xe1"], paid, 20_000_000n, PRICE),
      cycleCost(2, ["0xc1", "0xr1", "0xs1", "0xe1"], paid, 100n, PRICE),
      cycleCost(3, ["0xc1", "0xr1", "0xe1"], paid, null, PRICE),
    ];
    const s = summarise(costs);
    expect(s).toMatchObject({ trades: 2, refusals: 1, tradeGas: 530_000n, refusalGas: 230_000n });
    // 132 of 100 units: far above the kernel's 2%
    expect(s.worstShareBps).toBe(13_200);
    expect(costs[1]?.shareUnderOneBps).toBe(false);
    expect(s.worstShareBps).toBeGreaterThan(GAS_SHARE_MAX_BPS);
    expect(summarise([])).toEqual({ trades: 0, refusals: 0, tradeGas: null, refusalGas: null, worstShareBps: null });
  });

  it("names the same wrapped HSK as the gateway's network table", () => {
    const networks = readFileSync(join(__dirname, "..", "..", "..", "gateway", "src", "config", "networks.ts"), "utf8");
    const weth9 = [...networks.matchAll(/weth9: a\("(0x[0-9a-fA-F]{40})"\)/g)].map((m) => m[1]);
    expect(weth9).toEqual([CHAINS[177]?.whsk, CHAINS[133]?.whsk]);
  });
});
