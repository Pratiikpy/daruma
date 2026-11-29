// PRD C6, PRODUCT 4.6 and 14 q6: the presets are whole, valid mandates whose trade size comes from the vault's value or
// the pool's depth, whichever is smaller, with the basis said; and each is a step tighter or looser than the next.
import { describe, expect, it } from "vitest";
import { invalid, type Mandate } from "../../src/lib/controls/mandate";
import {
  buildPreset,
  buildPresets,
  depthFor,
  monthFrom,
  roundDown2,
  type PoolDepth,
} from "../../src/lib/limits/presets";

const NOW = 1_795_915_172;
// the testnet USDT/WHSK pool as read on 2026-11-29: quote (USDT) is token0, fee 0.05%
const POOL: PoolDepth = {
  symbol: "WHSK",
  sqrtPriceX96: 9_053_363_164_654_683_253_497_109_281n,
  liquidity: 4_357_594_644_943_231_824_550n,
  fee: 500,
  quoteIsToken0: true,
};
const base = { quoteDecimals: 18, quoteSymbol: "USDT", pool: POOL, maxTwapWindow: 480, now: NOW };

describe("the depth a price move needs", () => {
  it("grows with the move and with the pool's liquidity", () => {
    expect(depthFor(POOL, 25)).toBeGreaterThan(depthFor(POOL, 10));
    const doubled = depthFor({ ...POOL, liquidity: POOL.liquidity * 2n }, 10);
    expect(doubled - depthFor(POOL, 10) * 2n).toBeLessThanOrEqual(2n);
  });

  it("is the virtual quote reserve times (root(1+i) - 1), whichever side the quote is", () => {
    // a pool at price 1 (sqrtPriceX96 = 2^96) has equal virtual reserves on both sides: L
    const flat = { ...POOL, sqrtPriceX96: 2n ** 96n, liquidity: 10n ** 24n, fee: 0 };
    const i1 = depthFor(flat, 100); // 1%: sqrt(1.01) - 1 = 0.00498756211...
    expect(i1).toBe(4_987_562_112_089_027_000_000n);
    expect(depthFor({ ...flat, quoteIsToken0: false }, 100)).toBe(i1);
  });
});

describe("the presets", () => {
  it("are valid mandates the vault would take, a month long, with the twap window the pools can serve", () => {
    for (const p of buildPresets({ ...base, equity: 780_017_313_687_943_470n })) {
      const m: Mandate = { ...p.mandate, version: 2n };
      expect(invalid(m)).toBeNull();
      expect(m.expiry).toBe(monthFrom(NOW));
      expect(m.twapWindow).toBeLessThanOrEqual(480);
    }
    expect(buildPreset("careful", { ...base, equity: 10n ** 18n }).twapCappedFrom).toBe(1_800);
    expect(buildPreset("careful", { ...base, maxTwapWindow: 1_800, equity: 10n ** 18n }).twapCappedFrom).toBeNull();
  });

  it("size a trade by the vault's value when that is the smaller, rounded down to two figures", () => {
    const p = buildPreset("balanced", { ...base, equity: 780_017_313_687_943_470n }); // 0.78 USDT
    expect(p.tradeBasis).toEqual({ kind: "share", bps: 1_000, of: 780_017_313_687_943_470n });
    expect(p.mandate.maxTradeQuote).toBe(78_000_000_000_000_000n); // 0.078 USDT
    expect(p.mandate.dailyNotionalQuote).toBe(p.mandate.maxTradeQuote * 6n);
  });

  it("size a trade by the pool's depth when the vault is larger than the pool can take", () => {
    const p = buildPreset("bold", { ...base, equity: 10n ** 30n });
    expect(p.tradeBasis).toEqual({ kind: "depth", bps: 50, symbol: "WHSK" });
    expect(p.mandate.maxTradeQuote).toBe(roundDown2(depthFor(POOL, 50)));
    expect(p.mandate.maxTradeQuote).toBeLessThanOrEqual(depthFor(POOL, 50));
  });

  it("fall back to the pool alone when the vault cannot be valued, and suggest no size when neither can be read", () => {
    expect(buildPreset("careful", { ...base, equity: null }).tradeBasis.kind).toBe("depth");
    const none = buildPreset("careful", { ...base, equity: null, pool: null });
    expect(none.noSize).toBe(true);
    expect(none.mandate.maxTradeQuote).toBe(0n);
  });

  it("cover a day of trades paying the pool's fee and the full impact allowed", () => {
    const p = buildPreset("careful", { ...base, equity: 10n ** 20n }); // 100 USDT: 5 USDT a trade
    // 15 USDT a day at 0.05% fee + 0.10% impact = 0.0225 USDT
    expect(p.mandate.dailyCostQuote).toBe(22_500_000_000_000_000n);
  });

  it("go from careful to bold in every size, pace and stop", () => {
    const [c, b, x] = buildPresets({ ...base, equity: 10n ** 20n }).map((p) => p.mandate);
    const keys = ["maxTradeQuote", "maxTradesPerDay", "maxAssetBps", "dailyLossBps", "stopLossBps", "maxImpactBps"];
    for (const k of keys as (keyof Omit<Mandate, "version">)[]) {
      expect(Number(c![k])).toBeLessThan(Number(b![k]));
      expect(Number(b![k])).toBeLessThan(Number(x![k]));
    }
    expect(c!.minCashBps).toBeGreaterThan(x!.minCashBps);
    expect(c!.cooldown).toBeGreaterThan(x!.cooldown);
  });

  it("round down, never up", () => {
    expect(roundDown2(78_001_731n)).toBe(78_000_000n);
    expect(roundDown2(99n)).toBe(99n);
    expect(roundDown2(12_345n)).toBe(12_000n);
  });
});
