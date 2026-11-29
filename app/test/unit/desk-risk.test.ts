// PRD P6, PRODUCT 4.4 item 7: the risk panel's gauges against each limit, and every protection in force with its
// reason and when it lifts, following the vault's own rules (the ladder's 4/6/10%, the daily loss latch, the cooldown,
// the re-entry wait, a pause, a halt, the dead-man rule).
import { describe, expect, it } from "vitest";
import type { Mandate } from "../../src/lib/controls/mandate";
import { gauges, protections, type RiskInput } from "../../src/lib/desk/risk";

const NOW = 1_800_000_000;
const DAY = Math.floor(NOW / 86_400);
const U = 10n ** 18n;
const M: Mandate = {
  version: 4n,
  expiry: BigInt(NOW + 30 * 86_400),
  maxTradeQuote: 20n * U,
  dailyNotionalQuote: 100n * U,
  dailyCostQuote: 2n * U,
  maxTradesPerDay: 10,
  cooldown: 600,
  maxAssetBps: 6_000,
  minCashBps: 3_000,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 250,
  minTradeProbBps: 5_500,
  stopLossBps: 300,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7_200,
  closeOnHalt: true,
};
const calm: RiskInput = {
  now: NOW,
  nav: 100n * U,
  mandate: M,
  day: DAY,
  dayTrades: 2,
  dayStartNav: 100n * U,
  hwmNav: 100n * U,
  lossDay: 0,
  ladderStep: 0,
  ladderUntil: 0,
  lastTradeAt: NOW - 3_600,
  paused: false,
  entriesPaused: false,
  entriesPausedReason: "",
  deadMan: false,
  positions: [{ symbol: "WHSK", value: 20n * U, reentryAfter: 0 }],
};

describe("the risk panel's gauges", () => {
  it("sets each use against its limit with a word", () => {
    const g = Object.fromEntries(gauges(calm).map((x) => [x.key, x]));
    expect(g["asset:WHSK"]).toMatchObject({ used: 20n * U, limit: 60n * U, level: "within" });
    expect(g.total).toMatchObject({ used: 20n * U, limit: 70n * U, level: "within" });
    expect(g.trades).toMatchObject({ used: 2n, limit: 10n, level: "within" });
    expect(g.loss).toMatchObject({ used: 0n, limit: 25n * 10n ** 17n });
    expect(g.drawdown).toMatchObject({ used: 0n, limit: 1_000n });
  });

  it("calls 80% near and 100% at the limit", () => {
    const g = Object.fromEntries(
      gauges({
        ...calm,
        dayTrades: 8,
        nav: 98n * U,
        positions: [{ symbol: "WHSK", value: 60n * U, reentryAfter: 0 }],
      }).map((x) => [x.key, x]),
    );
    expect(g.trades?.level).toBe("near");
    expect(g["asset:WHSK"]?.level).toBe("at"); // 60 of 58.8
    expect(g.loss).toMatchObject({ used: 2n * U, level: "near" }); // 2 of 2.5
    expect(g.drawdown?.used).toBe(200n);
  });

  it("leaves out what cannot be valued rather than showing zero", () => {
    const keys = gauges({ ...calm, nav: null }).map((x) => x.key);
    expect(keys).toEqual(["trades"]);
  });
});

describe("the protections in force", () => {
  it("is none when nothing applies", () => {
    expect(protections(calm)).toEqual([]);
  });

  it("names each ladder step's effect and end, the third until the owner resumes", () => {
    const one = protections({ ...calm, ladderStep: 1, ladderUntil: NOW + 6 * 3_600 });
    expect(one).toEqual([
      expect.objectContaining({
        key: "ladder",
        until: NOW + 21_600,
        what: expect.objectContaining({ en: "Trade size cut to 75%" }),
      }),
    ]);
    expect(protections({ ...calm, ladderStep: 2, ladderUntil: 5 })[0]?.what.en).toBe("Trade size cut to 50%");
    const three = protections({ ...calm, ladderStep: 3, ladderUntil: 2 ** 53 - 1 })[0];
    expect(three).toMatchObject({ until: null, what: { en: "No new buys until the owner resumes" } });
    expect(three?.why.en).toBe("the vault fell 10% or more below its high");
  });

  it("lifts the daily latches at the end of the vault's day and the cooldown after its wait", () => {
    const p = protections({ ...calm, lossDay: DAY, dayTrades: 10, lastTradeAt: NOW - 60 });
    expect(p.map((x) => [x.key, x.until])).toEqual([
      ["dailyLoss", (DAY + 1) * 86_400],
      ["tradesUsed", (DAY + 1) * 86_400],
      ["cooldown", NOW - 60 + 600],
    ]);
    expect(p.every((x) => /[가-힣]/.test(x.what.ko) && /[가-힣]/.test(x.why.ko))).toBe(true);
  });

  it("says a re-entry wait, a pause with its reason, a halt and the dead-man rule", () => {
    const p = protections({
      ...calm,
      paused: true,
      entriesPaused: true,
      entriesPausedReason: "by the guardian",
      deadMan: true,
      positions: [{ symbol: "WHSK", value: 0n, reentryAfter: NOW + 900 }],
    });
    expect(p.map((x) => x.key)).toEqual(["halted", "reentry:WHSK", "entries", "deadMan"]);
    expect(p.find((x) => x.key === "entries")?.why.en).toBe("the guardian paused them");
    expect(p.find((x) => x.key === "reentry:WHSK")?.until).toBe(NOW + 900);
    expect(p.find((x) => x.key === "deadMan")?.why.en).toBe("the agent has been silent longer than its 120 min limit");
  });

  it("shows a reason the app does not know as it was recorded", () => {
    const p = protections({ ...calm, entriesPaused: true, entriesPausedReason: "Drawdown" });
    expect(p[0]?.why.en).toBe("Drawdown");
  });
});
