// Z7a (PRODUCT 12 step 2): several requests in one message are each proposed; the limits merge into one card (one
// signature, one nonce), each asset or pause is its own card, and a part that cannot be done or was not read is said.
import { describe, expect, it } from "vitest";
import type { Mandate } from "../../src/lib/controls/mandate";
import { parse, parseAll } from "../../src/lib/controls/parse";
import { propose, proposeAll, type Proposal, type VaultState } from "../../src/lib/controls/proposal";

const E18 = 10n ** 18n;

// the testnet vault's initial mandate (deployments/133.json)
const MANDATE: Mandate = {
  version: 1n,
  expiry: 1_798_471_282n,
  maxTradeQuote: 20n * E18,
  dailyNotionalQuote: 100n * E18,
  dailyCostQuote: 2n * E18,
  maxTradesPerDay: 10,
  cooldown: 600,
  maxAssetBps: 6000,
  minCashBps: 3000,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 500,
  minTradeProbBps: 5500,
  stopLossBps: 500,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7200,
  closeOnHalt: true,
};

const POOL = "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab" as const;
const STATE: VaultState = {
  mandate: MANDATE,
  nav: 78n * E18,
  quoteDecimals: 18,
  quoteSymbol: "USDT",
  assets: [{ symbol: "WHSK", pool: POOL, enabled: true, sellOnly: false, minLiquidity: 1000n }],
  loosenDelay: 3600,
  queued: null,
  entriesPaused: false,
};

const kinds = (text: string) => parseAll(text).map((r) => r.intent);

describe("reading several requests", () => {
  it("splits on and, then, semicolons and commas, never inside a number", () => {
    expect(kinds("be more careful and stop trading WBTC")).toEqual([
      { kind: "scale", control: "risk", direction: "tighter" },
      { kind: "asset", op: "stop", symbol: "WBTC" },
    ]);
    expect(kinds("stop WBTC; pause")).toEqual([{ kind: "asset", op: "stop", symbol: "WBTC" }, { kind: "pause" }]);
    expect(kinds("trade smaller, then less often").map((i) => i.kind)).toEqual(["scale", "scale"]);
    const amounts = kinds("no more than 1,000 a day in total, at most 3 trades a day");
    expect(amounts.map((i) => i.kind === "set" && i.setting)).toEqual(["dailyNotional", "tradesPerDay"]);
    expect(JSON.stringify(amounts)).toContain('"amount":"1000"');
  });

  it("reads Korean connectives the same way", () => {
    expect(kinds("더 조심하고 WBTC 거래는 멈춰")).toEqual([
      { kind: "scale", control: "risk", direction: "tighter" },
      { kind: "asset", op: "stop", symbol: "WBTC" },
    ]);
    expect(kinds("거래를 줄이고 WBTC는 멈춰").map((i) => i.kind)).toEqual(["scale", "asset"]);
    expect(kinds("더 조심해 그리고 WETH 빼").map((i) => i.kind)).toEqual(["scale", "asset"]);
  });

  it("reads the demo's sentence: halve the risk, and stop buying BTC (PRD section 13)", () => {
    expect(kinds("리스크를 절반으로 줄이고 BTC는 그만 사")).toEqual([
      { kind: "scale", control: "risk", direction: "tighter" },
      { kind: "asset", op: "stop", symbol: "BTC" },
    ]);
    expect(kinds("리스크 줄여").map((i) => i.kind)).toEqual(["scale"]);
    expect(kinds("halve the risk and stop buying BTC")).toEqual([
      { kind: "scale", control: "risk", direction: "tighter" },
      { kind: "asset", op: "stop", symbol: "BTC" },
    ]);
  });

  it("continues an asset request with a bare symbol", () => {
    expect(kinds("stop trading WETH and WBTC")).toEqual([
      { kind: "asset", op: "stop", symbol: "WETH" },
      { kind: "asset", op: "stop", symbol: "WBTC" },
    ]);
  });

  it("keeps a part it could not read, with its words, beside the parts it could", () => {
    expect(parseAll("don't trade bigger and stop WBTC")).toEqual([
      { text: "don't trade bigger", intent: { kind: "unknown" } },
      { text: "stop wbtc", intent: { kind: "asset", op: "stop", symbol: "WBTC" } },
    ]);
  });

  it("never loses a part the whole message only seemed to cover", () => {
    // the whole reads as its second part alone; the first is said, not dropped
    expect(parseAll("max 1,000 usdt a day, at most 3 trades a day")).toEqual([
      { text: "max 1,000 usdt a day", intent: { kind: "unknown" } },
      { text: "at most 3 trades a day", intent: parse("at most 3 trades a day") },
    ]);
  });

  it("reads a message whole when only the whole makes sense, exactly as before", () => {
    expect(kinds("black and white")).toEqual([{ kind: "unknown" }]);
    for (const one of ["max 12.5 a trade", "be more careful", "WBTC 거래 그만", "pause"])
      expect(kinds(one)).toEqual([parse(one)]);
  });
});

describe("proposing several requests", () => {
  const cards = (text: string, v: VaultState = STATE): Proposal[] => proposeAll(parseAll(text), v);

  it("PRODUCT 12's step: the careful card, and WBTC said to be not traded here", () => {
    const [careful, wbtc] = cards("be more careful and stop trading WBTC");
    expect(careful?.ok && careful.route.kind).toBe("sign");
    expect(!wbtc?.ok && wbtc?.reason.en).toBe("This vault does not trade WBTC, so there is nothing to stop.");
  });

  it("merges every limits change into one card: one signature", () => {
    const all = cards("max 12 a trade and at most 4 trades a day");
    expect(all).toHaveLength(1);
    const p = all[0];
    if (!p?.ok) throw new Error("expected one card");
    expect(p.route.kind).toBe("sign");
    expect(p.changes.map((c) => c.field).sort()).toEqual(["maxTradeQuote", "maxTradesPerDay"]);
    expect(p.title.en).toBe(
      `${(propose(parse("max 12 a trade"), STATE) as { title: { en: string } }).title.en} · ${(propose(parse("at most 4 trades a day"), STATE) as { title: { en: string } }).title.en}`,
    );
  });

  it("gives an asset its own card beside the limits card", () => {
    const all = cards("max 12 a trade and stop trading WHSK");
    expect(all.map((p) => p.ok && p.route.kind)).toEqual(["sign", "disablePool"]);
  });

  it("refuses two values for the same limit instead of choosing one", () => {
    const all = cards("max 12 a trade and max 15 a trade");
    expect(all[0]?.ok).toBe(true);
    expect(!all[1]?.ok && all[1]?.reason.en).toContain("two different values");
  });

  it("says the part it did not read, quoting it", () => {
    const all = cards("don't trade bigger and stop trading WHSK");
    expect(!all[0]?.ok && all[0]?.reason.en).toBe(
      "I did not read “don't trade bigger” as a setting, so nothing is proposed for it.",
    );
    expect(all[1]?.ok && all[1].route.kind).toBe("disablePool");
  });

  it("one request is proposed exactly as before", () => {
    expect(cards("max 12.5 a trade")).toEqual([propose(parse("max 12.5 a trade"), STATE)]);
  });
});
