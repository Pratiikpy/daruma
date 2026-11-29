// PRD C1, C2: the live card's figures, each a pure function of the chain's values, against values worked out apart.
import { describe, expect, it } from "vitest";
import {
  buildCard,
  formatPrice,
  formatUnits,
  priceAtTick,
  sqrtRatioAtTick,
  valueAt,
  type CardFacts,
} from "../../src/lib/card";

// from the core's Python `chain/pricing.py` `sqrt_price_at_tick`, itself checked against TickMath on chain
const PYTHON: [number, bigint][] = [
  [0, 79228162514264337593543950336n],
  [1, 79232123823359799118286999568n],
  [-1, 79224201403219477170569942574n],
  [-301586, 22405272163727032570216n],
  [63837, 1927583145694511878206553772301n],
  [-202293, 3208946854769372902099490n],
  [887272, 1461446703485210103287273052203988822378723970342n],
  [-887272, 4295128739n],
];

describe("prices from ticks", () => {
  it("match TickMath exactly, as the core computes it", () => {
    for (const [tick, sqrt] of PYTHON) expect([tick, sqrtRatioAtTick(tick)]).toEqual([tick, sqrt]);
    expect(() => sqrtRatioAtTick(887273)).toThrow();
  });
  it("give the asset's price in the quote token for either token order", () => {
    // WHSK (18) / USDT (6) at tick -301586, WHSK token0: about 0.0800 USDT
    expect(formatPrice(priceAtTick(-301586, true), 18, 6)).toBe("0.0799");
    // the same pool seen the other way round inverts the price
    const inv = priceAtTick(301586, false);
    expect(formatPrice(inv, 18, 6)).toBe("0.0799");
    // 1,000 WHSK at that price
    expect(formatUnits(valueAt(1000n * 10n ** 18n, priceAtTick(-301586, true)), 6)).toBe("79.97");
  });
});

const facts = (over: Partial<CardFacts> = {}): CardFacts => ({
  chainId: 133,
  mode: "live",
  vault: "0x58767CDFC12aA4B289f2cb330b35960058Db58fa",
  block: 36_364_258n,
  blockTime: 1_795_915_172,
  quoteSymbol: "USDT",
  quoteDecimals: 6,
  cash: 100_000_000n,
  navAtTwap: 118_000_000n,
  paused: false,
  entriesPaused: false,
  positions: [
    {
      asset: "0xA",
      symbol: "WHSK",
      assetDecimals: 18,
      assetIsToken0: true,
      pool: "0xP",
      qty: 250n * 10n ** 18n,
      cost: 20_000_000n,
      poolTick: -301586, // about 0.07997
      worldTick: -301463, // about 0.08096, 1.2% higher
      worldFresh: true,
    },
  ],
  mandate: {
    maxTradesPerDay: 6,
    dailyNotionalQuote: 100_000_000n,
    dailyCostQuote: 2_000_000n,
    dailyLossBps: 1000,
    expiry: 1_800_000_000,
    maxTradeQuote: 20_000_000n,
    stopLossBps: 300,
    heartbeatTimeout: 7_200,
  },
  risk: {
    day: Math.floor(1_795_915_172 / 86_400),
    dayTrades: 2,
    dayNotional: 40_000_000n,
    dayCost: 300_000n,
    dayStartNav: 120_000_000n,
    ladderStep: 0,
    lastHeartbeat: 1_795_915_000,
  },
  roles: {
    owner: "0x9b6b4259012307F85c9b692488c02B2c6765ea0f",
    guardian: null,
    agent: "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE",
    agentExpiry: 1_800_000_000,
    agentGas: 10n ** 16n,
    entriesPausedReason: "",
  },
  ...over,
});

describe("the card", () => {
  it("marks each position at the pool's and the world's price, and says why they differ", () => {
    const c = buildCard(facts());
    const p = c.positions[0];
    expect(p?.atPool.value).toBe(valueAt(250n * 10n ** 18n, priceAtTick(-301586, true)));
    expect(p?.atWorld?.value).toBe(valueAt(250n * 10n ** 18n, priceAtTick(-301463, true)));
    expect(c.equityAtPool).toBe(100_000_000n + (p?.atPool.value ?? 0n));
    expect(c.openPnlAtWorld).toBe((p?.atWorld?.value ?? 0n) - 20_000_000n);
    expect(c.marksLine?.en).toMatch(/^HSKSwap values these holdings 0\.\d\d USDT below the world price/);
    expect(c.today).toBe(-2_000_000n);
  });
  it("shows today's use as nothing yet while the vault's counters belong to an earlier day (independent review)", () => {
    const base = facts();
    const c = buildCard(facts({ risk: { ...base.risk, day: base.risk.day - 1 } }));
    expect(c.meters.map((m) => [m.label, m.used])).toEqual([
      ["trades today", 0n],
      ["traded today", 0n],
      ["cost today", 0n],
    ]);
  });

  it("keeps the card when the vault cannot value itself, and says why today is unknown", () => {
    const c = buildCard(facts({ navAtTwap: null }));
    expect(c.today).toBeNull();
    expect(c.todayNote?.en).toContain("cannot value itself");
    expect(c.meters.map((m) => m.label)).not.toContain("loss today");
    expect(c.equityAtPool).toBe(buildCard(facts()).equityAtPool);
  });

  it("says the limits have expired rather than trading inside them", () => {
    const base = facts();
    expect(buildCard(facts({ mandate: { ...base.mandate, expiry: base.blockTime } })).state).toBe("limits expired");
    expect(buildCard(facts({ paused: true, mandate: { ...base.mandate, expiry: base.blockTime } })).state).toBe(
      "paused",
    );
  });

  it("does not call the whole balance today's gain before the vault has opened the day", () => {
    const base = facts();
    for (const risk of [
      { ...base.risk, dayStartNav: 0n },
      { ...base.risk, day: base.risk.day - 1 },
    ]) {
      const c = buildCard(facts({ risk }));
      expect(c.today).toBeNull();
      expect(c.todayNote?.en).toBe("the vault has not opened today yet: it does at its first trade or checkpoint");
      expect(c.meters.map((m) => m.label)).not.toContain("loss today");
    }
  });
  it("shows only the pool's mark when the world price on chain is stale, and says so", () => {
    const [only] = facts().positions;
    const c = buildCard(facts({ positions: [{ ...(only as NonNullable<typeof only>), worldFresh: false }] }));
    expect(c.equityAtWorld).toBeNull();
    expect(c.marksLine?.en).toBe("The world price on chain is stale, so only the pool's price marks the positions.");
  });
  it("leaves out empty positions and reads the mandate's meters from the vault's own counters", () => {
    const c = buildCard(facts({ positions: [] }));
    expect(c.positions).toEqual([]);
    expect(c.marksLine).toBeNull();
    expect(c.meters.map((m) => [m.label, m.used, m.limit])).toEqual([
      ["trades today", 2n, 6n],
      ["traded today", 40_000_000n, 100_000_000n],
      ["cost today", 300_000n, 2_000_000n],
      ["loss today", 2_000_000n, 12_000_000n],
    ]);
  });
  it("reports pause states as the vault does", () => {
    expect(buildCard(facts({ paused: true })).state).toBe("paused");
    expect(buildCard(facts({ entriesPaused: true })).state).toBe("entries paused");
  });

  it("reports the vault's dead-man rule at the block read, as the vault applies it", () => {
    const base = facts();
    const timeout = base.mandate.heartbeatTimeout;
    const quiet = { ...base.risk, lastHeartbeat: base.blockTime - timeout - 1 };
    expect(buildCard(facts({ risk: quiet })).state).toBe("agent stopped");
    const edge = { ...base.risk, lastHeartbeat: base.blockTime - timeout };
    expect(buildCard(facts({ risk: edge })).state).toBe("trading");
    expect(buildCard(facts({ risk: quiet, mandate: { ...base.mandate, heartbeatTimeout: 0 } })).state).toBe("trading");
    const noAgent = { ...base.roles, agent: "0x" + "0".repeat(40) };
    expect(buildCard(facts({ risk: quiet, roles: noAgent })).state).toBe("trading");
    expect(buildCard(facts({ risk: { ...quiet, lastHeartbeat: 0 } })).state).toBe("trading");
  });
  it("formats amounts exactly, with a minus sign for a loss", () => {
    expect(formatUnits(-1_234_567n, 6)).toBe("−1.23");
    expect(formatUnits(1_234_567_890n, 6)).toBe("1,234.56");
  });
});
