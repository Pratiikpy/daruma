// A rule said in words (HUMAN 14): what is read, in English and in Korean, and what is refused instead of guessed.
import { describe, expect, it } from "vitest";
import { route } from "../../src/lib/answer/ask";
import { parseRule, type RuleDraft } from "../../src/lib/rules/parse";

function draft(text: string): RuleDraft {
  const r = parseRule(text);
  if (r.kind !== "draft") throw new Error(`${text}: ${JSON.stringify(r)}`);
  return r.draft;
}
const refused = (text: string): string => {
  const r = parseRule(text);
  if (r.kind !== "refused") throw new Error(`${text}: not refused: ${JSON.stringify(r)}`);
  return r.reason.en;
};

describe("a rule said in English", () => {
  it("reads a buy with a price cap", () => {
    const d = draft("buy 20 USDT of WHSK under 0.015");
    expect(d).toMatchObject({ side: "buy", price: "0.015", planSeconds: null, sliced: false });
    expect(d.amount).toEqual({ value: "20", unit: "quote", quoteWord: "usdt" });
    expect(d.symbols[0]).toBe("WHSK");
  });

  it("tells the price from the amount when both are in the quote token", () => {
    const d = draft("buy WHSK when it drops below 0.015 USDT, up to 20 USDT");
    expect(d.price).toBe("0.015");
    expect(d.amount).toEqual({ value: "20", unit: "quote", quoteWord: "usdt" });
    expect(d.symbols[0]).toBe("WHSK");
  });

  it("reads a sell with a price floor, and the asset as the unit", () => {
    const d = draft("sell 0.05 WHSK above 70");
    expect(d).toMatchObject({ side: "sell", price: "70" });
    expect(d.amount).toEqual({ value: "0.05", unit: "asset", quoteWord: null });
    expect(d.symbols[0]).toBe("WHSK");
  });

  it("reads a plan over time: sliced, a period, no price said", () => {
    const d = draft("buy 200 USDT of WHSK over a week");
    expect(d).toMatchObject({ side: "buy", sliced: true, planSeconds: 604_800, price: null, margin: null });
    expect(d.amount?.value).toBe("200");
  });

  it("reads a stated margin and a stated number of pieces", () => {
    const d = draft("buy 120 USDT of WHSK over 3 days in 6 parts with a 2.5% margin");
    expect(d).toMatchObject({ planSeconds: 259_200, slices: 6, sliced: true });
    expect(d.margin).toEqual({ percent: "2.5", worse: true });
  });

  it("reads a margin below today's price as the stricter one for a buy", () => {
    expect(draft("buy 50 USDT of WHSK 3% below the current price").margin).toEqual({ percent: "3", worse: false });
    expect(draft("sell 1 WHSK 3% below the current price").margin).toEqual({ percent: "3", worse: true });
  });

  it("reads how long a rule stays valid", () => {
    expect(draft("buy 20 USDT of WHSK under 0.015 for 3 days").validSeconds).toBe(259_200);
  });

  it("reads thousands separators and k", () => {
    expect(draft("buy 1,000 USDT of WHSK under 0.02").amount?.value).toBe("1000");
    expect(draft("buy 2k USDT of WHSK under 0.02").amount?.value).toBe("2000");
  });

  it("ignores a polite lead-in", () => {
    expect(draft("please buy 20 USDT of WHSK under 0.015").side).toBe("buy");
    expect(draft("I want to sell 1 WHSK above 70").side).toBe("sell");
  });

  it("reads an amount with a dollar sign", () => {
    expect(draft("buy $20 of WHSK under 0.015").amount).toEqual({ value: "20", unit: "quote", quoteWord: "$" });
  });
});

describe("a rule said in Korean", () => {
  it("reads a buy with a price cap", () => {
    const d = draft("WHSK를 0.015 이하에서 20 USDT 매수");
    expect(d).toMatchObject({ side: "buy", price: "0.015", sliced: false });
    expect(d.amount).toEqual({ value: "20", unit: "quote", quoteWord: "usdt" });
    expect(d.symbols[0]).toBe("WHSK");
  });

  it("reads a plan sliced over a week", () => {
    const d = draft("일주일 동안 200 USDT로 WHSK 분할 매수");
    expect(d).toMatchObject({ side: "buy", sliced: true, planSeconds: 604_800, price: null });
    expect(d.amount?.value).toBe("200");
    expect(d.symbols[0]).toBe("WHSK");
  });

  it("reads a sell with a floor", () => {
    const d = draft("WHSK 0.05개 말고 70 이상에서 0.05 WHSK 매도".replace("0.05개 말고 ", ""));
    expect(d).toMatchObject({ side: "sell", price: "70" });
    expect(d.amount).toEqual({ value: "0.05", unit: "asset", quoteWord: null });
  });

  it("reads a period as a validity when nothing is sliced", () => {
    const d = draft("WHSK를 0.015 이하에서 20 USDT 매수 3일간");
    expect(d).toMatchObject({ sliced: false, validSeconds: 259_200, planSeconds: null });
  });

  it("reads a number of pieces", () => {
    const d = draft("3일 동안 90 USDT로 WHSK 3번에 나눠 매수");
    expect(d).toMatchObject({ slices: 3, sliced: true, planSeconds: 259_200 });
  });
});

describe("what is refused instead of guessed", () => {
  it("a buy that waits for a higher price", () => {
    expect(refused("buy 20 USDT of WHSK above 0.02")).toMatch(/cap the price/);
  });
  it("a sell that waits for a lower price", () => {
    expect(refused("sell 1 WHSK under 5")).toMatch(/price floor/);
  });
  it("a repeating buy", () => {
    expect(refused("buy 10 USDT of WHSK every day")).toMatch(/repeating/);
    expect(refused("매일 10 USDT로 WHSK 매수")).toMatch(/repeating/);
  });
  it("two different amounts, two prices, a price and a margin", () => {
    expect(refused("buy 20 USDT and 30 USDT of WHSK under 0.015")).toMatch(/more than one amount/);
    expect(refused("buy 20 USDT of WHSK under 0.015 and under 0.016")).toMatch(/more than one price/);
    expect(refused("buy 20 USDT of WHSK under 0.015 within 3%")).toMatch(/either a price limit or a margin/);
  });
  it("pieces with no period, and a rule that ends before its plan", () => {
    expect(refused("buy 20 USDT of WHSK under 0.015 in 4 parts")).toMatch(/over how long/);
    expect(refused("buy 70 USDT of WHSK over a week for 2 days")).toMatch(/end before the plan/);
  });
  it("a buy and a sell in one Korean sentence", () => {
    expect(parseRule("WHSK 매수 매도").kind).toBe("refused");
  });
});

describe("what is not a rule", () => {
  it.each([
    "what am I holding?",
    "should I buy WHSK?",
    "max 25 a trade",
    "stop trading WBTC",
    "be more careful",
    "why did you buy WHSK",
    "stop buying WBTC",
    "WBTC 매수 그만",
    "뭘 갖고 있어?",
    "",
  ])("%s", (t) => expect(parseRule(t).kind).toBe("none"));
});

describe("the chat routes a rule to a rule card", () => {
  it.each([
    "buy 20 USDT of WHSK under 0.015",
    "sell 0.05 WHSK above 70",
    "WHSK를 0.015 이하에서 20 USDT 매수",
    "buy WHSK",
  ])("%s", (t) => expect(route(t)).toBe("rule"));
  it("leaves settings and questions alone", () => {
    expect(route("max 25 a trade")).toBe("setting");
    expect(route("what am I holding?")).toBe("positions");
  });
});
