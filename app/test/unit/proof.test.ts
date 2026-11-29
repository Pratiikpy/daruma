// Z1: the proof screen's words and figures. A note becomes a sentence with the price the pool's own formula gives its
// tick; the outcome on both prices with its squared error; how often the stated probability leaned the right way; the
// calibration against a coin flip and the sample's size; the tier and the cap it sets; the heartbeat and the oldest
// open decision.
import { describe, expect, it } from "vitest";
import { priceAtTick } from "../../src/lib/card";
import {
  brier,
  calibrationLines,
  claimSide,
  livenessLines,
  noteSentence,
  outcomeLines,
  rightCount,
  tickPrice,
  tierLine,
} from "../../src/lib/proof";

// WHSK (18 decimals) against testnet USDT (18 decimals); WHSK is token1 in the testnet pool, so the price is 1/ratio
const WHSK = { symbol: "WHSK", decimals: 18, assetIsToken0: false };
const USDT = { symbol: "USDT", decimals: 18 };
const NOTE = { above: true, levelTick: -43_570, probBps: 6_200, horizon: 600, trade: true };
const AT = Date.UTC(2026, 10, 29, 6, 5) / 1000;

describe("a note as a sentence", () => {
  it("states the decision, the claim with its price, when it is measured and the stated probability", () => {
    const price = tickPrice(NOTE.levelTick, WHSK, 18);
    // the pool's formula: token1 per token0 at the tick, inverted for an asset that is token1
    const p = priceAtTick(NOTE.levelTick, false);
    expect(Number(price)).toBeCloseTo(Number(p.num) / Number(p.den), 3);
    expect(noteSentence(NOTE, WHSK, USDT, AT, "en")).toBe(
      `Traded. The claim: WHSK's average price on the pool ends below ${price} USDT at 2026-11-29 06:15 UTC (10 min after the commitment), with a stated probability of 62%.`,
    );
    const ko = noteSentence({ ...NOTE, trade: false, above: false, horizon: 3_600 }, WHSK, USDT, AT, "ko");
    expect(ko).toContain("거래 거절");
    expect(ko).toContain("약속 후 1시간");
    expect(ko).toContain("이상에서");
  });
});

describe("which way a claim points", () => {
  it("flips the tick's direction into the asset's price when the asset is token1, and keeps the tie on its side", () => {
    expect(claimSide(true, true)).toBe("above");
    expect(claimSide(true, false)).toBe("below");
    expect(claimSide(false, true)).toBe("atOrBelow");
    // the fork's real decision: above false, WHSK token1, so the price ends at or above the level
    expect(claimSide(false, false)).toBe("atOrAbove");
  });
});

describe("the outcome on two prices", () => {
  const S = {
    poolOutcome: true,
    poolTick: -43_500,
    refOutcome: false,
    refTick: -43_600,
    refFresh: true,
    late: false,
    squaredErrorBps2: 14_440_000,
  };
  it("says each price's result and the squared error", () => {
    const lines = outcomeLines(S, WHSK, 18, "USDT", "en");
    expect(lines[0]).toMatch(/^On the pool's average \([\d.]+ USDT\): came true\.$/);
    expect(lines[1]).toMatch(/^On the world reference \([\d.]+ USDT\): did not come true\.$/);
    // (1 - 0.62)^2 = 0.1444
    expect(lines[2]).toBe("Squared error 0.1444.");
  });
  it("says when the reference was stale, and when the settlement was late", () => {
    const lines = outcomeLines({ ...S, refFresh: false, late: true }, WHSK, 18, "USDT", "ko");
    expect(lines[1]).toBe("정산 때 시장 기준 가격이 오래되어 풀 평균만 셉니다.");
    expect(lines[2]).toContain("늦게 정산됨");
  });
});

describe("how often it leaned right", () => {
  const d = (probBps: number, came: boolean, status = "settled") => ({
    status,
    note: { ...NOTE, probBps },
    settled: {
      poolOutcome: came,
      poolTick: 0,
      refOutcome: came,
      refTick: 0,
      refFresh: true,
      late: false,
      squaredErrorBps2: 0,
    },
  });
  it("counts a probability above 50% that came true and one below 50% that did not; 50% leans neither way", () => {
    expect(rightCount([d(7_000, true), d(3_000, false), d(7_000, false), d(5_000, true)])).toEqual({
      right: 2,
      called: 3,
    });
  });
  it("leaves out decisions not settled and decisions never revealed", () => {
    expect(rightCount([d(7_000, true, "revealed"), { status: "unrevealed", note: null, settled: null }])).toEqual({
      right: 0,
      called: 0,
    });
  });
});

describe("calibration, the tier and liveness", () => {
  it("says there is no score before anything settles", () => {
    expect(calibrationLines({ brierBps: 0, covered: 0, settledTotal: 0 }, "en")).toEqual([
      "No decision has settled yet, so there is no score.",
    ]);
  });
  it("puts the score beside a coin flip, and says a small sample cannot tell skill from luck", () => {
    const lines = calibrationLines({ brierBps: 1_800, covered: 12, settledTotal: 12 }, "en");
    expect(lines[0]).toBe(
      "Brier score 0.1800 over the last 12 settled decisions; always saying 50% scores 0.2500, so it is better than a coin flip. Lower is better.",
    );
    expect(lines[1]).toBe("With 12 settled, the sample is too small to tell skill from luck.");
    expect(calibrationLines({ brierBps: 3_000, covered: 64, settledTotal: 80 }, "en")).toHaveLength(1);
    expect(calibrationLines({ brierBps: 3_000, covered: 64, settledTotal: 80 }, "en")[0]).toContain("worse than");
    expect(brier(2_500)).toBe("0.2500");
    expect(calibrationLines({ brierBps: 3_600, covered: 1, settledTotal: 1 }, "en")[0]).toContain(
      "over the one settled decision;",
    );
  });
  it("names the probation tier and the cap it sets, from the book's own numbers", () => {
    const t = {
      sizeTierBps: 5_000,
      settledTotal: 0,
      coldStartCount: 20,
      maxTradeQuote: 20n * 10n ** 18n,
      quoteDecimals: 18,
      quoteSymbol: "USDT",
    };
    expect(tierLine(t, "en")).toBe(
      "Probation: until 20 decisions have settled (0 so far), the agent may use 50% of your largest trade, at most 10.00 USDT.",
    );
    expect(tierLine({ ...t, settledTotal: 25, sizeTierBps: 0 }, "en")).toContain("trade nothing");
    expect(tierLine({ ...t, settledTotal: 25, sizeTierBps: 7_500 }, "ko")).toContain("15.00 USDT");
  });
  it("says the heartbeat's age, a heartbeat past the limit, and the oldest decision still open", () => {
    const now = AT + 7_300;
    expect(livenessLines({ lastHeartbeat: AT, heartbeatTimeout: 7_200, oldestOpen: null }, now, "en")).toEqual([
      "Last heartbeat 2 h ago, past the vault's limit: anyone may close open positions.",
      "Every decision is settled.",
    ]);
    expect(
      livenessLines(
        { lastHeartbeat: now - 30, heartbeatTimeout: 7_200, oldestOpen: { id: 4, committedAt: now - 600 } },
        now,
        "en",
      ),
    ).toEqual(["Last heartbeat 30 s ago.", "Oldest unsettled: decision #4, committed 10 min ago."]);
    expect(livenessLines({ lastHeartbeat: 0, heartbeatTimeout: 7_200, oldestOpen: null }, now, "ko")[0]).toMatch(
      /[가-힣]/,
    );
  });
});
