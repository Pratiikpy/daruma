// The chat's own published examples (QA 2026-12-02, "hold the product to its promises"): the README and the Limits form
// print these sentences, so each typed as printed must be read as what it says. "never put more than twenty USDT in
// one trade" had been read as "stop trading PUT", and 12 of the form's 18 sentences were not read at all.
import { describe, expect, it } from "vitest";
import { parse } from "../../src/lib/controls/parse";

const set = (control: string, setting: string, unit: string, amount: string) => ({
  kind: "set",
  control,
  setting,
  value: { unit, amount },
});

describe("the sentences the README and the Limits form print, typed as printed", () => {
  it.each([
    ["never put more than twenty USDT in one trade", set("size", "maxTrade", "quote", "20")],
    ["Never put more than 15 USDT in one trade", set("size", "maxTrade", "quote", "15")],
    ["never put more than 15 usdt into one trade", set("size", "maxTrade", "quote", "15")],
    ["don't spend more than 10 USDT per trade", set("size", "maxTrade", "quote", "10")],
    ["do not risk more than $12 on a single trade", set("size", "maxTrade", "quote", "12")],
    ["never put more than 60% of the vault into one asset", set("risk", "maxAsset", "percent", "60")],
    ["Never put more than 40 percent of my money in a single asset", set("risk", "maxAsset", "percent", "40")],
    ["always keep at least 30% of the vault in cash", set("risk", "minCash", "percent", "30")],
    ["trade at most 10 times a day", set("frequency", "tradesPerDay", "count", "10")],
    ["wait at least 10 minutes between trades", set("frequency", "cooldown", "seconds", "600")],
    ["stop for the day after losing 5%", set("risk", "dailyLoss", "percent", "5")],
    ["close a position if it falls 5% from my cost", set("risk", "stopLoss", "percent", "5")],
    ["take profit when a position is 8% above my cost", set("risk", "takeProfit", "percent", "8")],
    ["한 번에 20 USDT보다 많이 넣지 않기", set("size", "maxTrade", "quote", "20")],
    ["한 자산에 금고의 60%보다 많이 넣지 않기", set("risk", "maxAsset", "percent", "60")],
    ["금고의 30% 이상은 항상 현금으로 두기", set("risk", "minCash", "percent", "30")],
    ["하루에 최대 10번 거래하기", set("frequency", "tradesPerDay", "count", "10")],
    ["거래 사이에 최소 10분 기다리기", set("frequency", "cooldown", "seconds", "600")],
    ["하루에 5% 잃으면 그날은 멈추기", set("risk", "dailyLoss", "percent", "5")],
    ["매수가보다 5% 떨어지면 포지션 닫기", set("risk", "stopLoss", "percent", "5")],
    ["매수가보다 8% 오르면 이익 실현하기", set("risk", "takeProfit", "percent", "8")],
  ])("%s", (text, intent) => {
    expect(parse(text)).toEqual(intent);
  });

  it("keeps reading a pause as a pause, a mood as a mood, and a real asset as an asset", () => {
    expect(parse("stop trading")).toEqual({ kind: "pause" });
    expect(parse("trade less often")).toMatchObject({ kind: "scale", control: "frequency" });
    expect(parse("stop trading wbtc")).toEqual({ kind: "asset", op: "stop", symbol: "WBTC" });
    expect(parse("never trade weth")).toEqual({ kind: "asset", op: "stop", symbol: "WETH" });
  });

  it("never reads the word 'put' as an asset to stop", () => {
    for (const t of ["never put more than 15 USDT in one trade", "never put more than 60% of the vault into one asset"])
      expect(parse(t)).not.toMatchObject({ kind: "asset" });
  });
});
