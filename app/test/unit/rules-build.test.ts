// A rule draft to the exact rule the owner signs (HUMAN 14): the tick that holds the price limit for each token order,
// rounding in the owner's favour, slicing, defaults said on the card, and what is refused.
import { describe, expect, it } from "vitest";
import { priceAtTick } from "../../src/lib/card";
import { buildRule, defaultSlices } from "../../src/lib/rules/build";
import { describeRule } from "../../src/lib/rules/describe";
import { parseRule } from "../../src/lib/rules/parse";
import {
  comparePrice,
  limitTickFor,
  movePrice,
  plainUnits,
  priceFromDecimal,
  priceText,
} from "../../src/lib/rules/price";
import { facts, NOW, numeric, pool, POOL_B, tickAt } from "../support/rulesFacts";

const SALT = 7n;

function build(text: string, f = facts()) {
  const r = parseRule(text);
  if (r.kind !== "draft") throw new Error(`${text}: ${r.kind}`);
  return buildRule(r.draft, f, SALT);
}
function ok(text: string, f = facts()) {
  const b = build(text, f);
  if (!b.ok) throw new Error(`${text}: ${b.reason.en}`);
  return b;
}
const why = (text: string, f = facts()): string => {
  const b = build(text, f);
  if (b.ok) throw new Error(`${text}: built`);
  return b.reason.en;
};
const L = (price: string) => {
  const p = priceFromDecimal(price, 6, 18);
  if (p === null) throw new Error(price);
  return p;
};

describe("the tick that holds a price limit", () => {
  for (const token0 of [true, false]) {
    const order = token0 ? "asset is token0" : "asset is token1";
    it(`a buy never pays more than the limit (${order})`, () => {
      const t = limitTickFor(L("0.015"), token0, "buy");
      expect(t).not.toBeNull();
      expect(comparePrice(priceAtTick(t as number, token0), L("0.015"))).toBeLessThanOrEqual(0);
      // the next tick towards a higher price would be past it: the limit is as close as the pool's steps allow
      const worse = token0 ? (t as number) + 1 : (t as number) - 1;
      expect(comparePrice(priceAtTick(worse, token0), L("0.015"))).toBeGreaterThan(0);
    });
    it(`a sell never takes less than the limit (${order})`, () => {
      const t = limitTickFor(L("70"), token0, "sell");
      expect(comparePrice(priceAtTick(t as number, token0), L("70"))).toBeGreaterThanOrEqual(0);
      const worse = token0 ? (t as number) - 1 : (t as number) + 1;
      expect(comparePrice(priceAtTick(worse, token0), L("70"))).toBeLessThan(0);
    });
  }

  it("the asset's price rises with the tick for token0 and falls for token1", () => {
    expect(tickAt("0.02", true)).toBeGreaterThan(tickAt("0.01", true));
    expect(tickAt("0.02", false)).toBeLessThan(tickAt("0.01", false));
    // the same price is, to within a step, the same tick mirrored
    expect(Math.abs(tickAt("0.015", true) + tickAt("0.015", false))).toBeLessThanOrEqual(1);
  });

  it("holds a price that falls exactly on a tick to that tick", () => {
    const exact = priceAtTick(-318_000, true);
    expect(limitTickFor(exact, true, "buy")).toBe(-318_000);
    expect(limitTickFor(exact, true, "sell")).toBe(-318_000);
  });

  it("is null when no tick can hold the price", () => {
    expect(limitTickFor({ num: 10n ** 80n, den: 1n }, true, "sell")).toBeNull();
  });
});

describe("a rule built from words", () => {
  for (const token0 of [true, false]) {
    const f = facts({}, [pool({ assetIsToken0: token0 })]);
    const order = token0 ? "token0" : "token1";

    it(`a buy under a price (asset ${order}): the exact terms`, () => {
      const b = ok("buy 20 USDT of WHSK under 0.015", f);
      expect(b.rule).toMatchObject({
        buy: true,
        total: 20_000_000n,
        maxPerFill: 20_000_000n,
        minInterval: 0,
        salt: SALT,
        // valid for a week from the block's time
        expiry: BigInt(NOW + 7 * 86_400),
      });
      const eff = numeric(b.rule.limitTick, token0);
      expect(eff).toBeLessThanOrEqual(0.015);
      expect(eff).toBeGreaterThan(0.015 * 0.9998);
      expect(b.described.words.en).toContain("Buy up to 20 USDT of WHSK");
      expect(b.described.words.en).toContain("at most");
      expect(b.notes.map((n) => n.en).join(" ")).toContain("no end date");
    });

    it(`a sell above a price (asset ${order}): in asset units, at least the price`, () => {
      const b = ok("sell 0.05 WHSK above 70", f);
      expect(b.rule.buy).toBe(false);
      expect(b.rule.total).toBe(50_000_000_000_000_000n);
      const eff = numeric(b.rule.limitTick, token0);
      expect(eff).toBeGreaterThanOrEqual(70);
      expect(eff).toBeLessThan(70 * 1.0002);
      expect(b.described.words.en).toContain("Sell up to 0.05 WHSK");
      expect(b.described.words.en).toContain("at least");
    });

    it(`a plan over a week (asset ${order}): sliced, limit a margin worse than today, said plainly`, () => {
      const b = ok("buy 200 USDT of WHSK over a week", f);
      expect(b.rule.total).toBe(200_000_000n);
      expect(b.rule.maxPerFill).toBe(28_571_429n); // ceil(200e6 / 7): seven fills cover the total
      expect(b.rule.maxPerFill * 7n).toBeGreaterThanOrEqual(b.rule.total);
      expect(b.rule.minInterval).toBe(86_400);
      expect(b.rule.expiry).toBe(BigInt(NOW + 8 * 86_400));
      const today = 0.0142;
      const eff = numeric(b.rule.limitTick, token0);
      expect(eff).toBeLessThanOrEqual(today * 1.03);
      expect(eff).toBeGreaterThan(today * 1.03 * 0.9998);
      const notes = b.notes.map((n) => n.en).join(" ");
      expect(notes).toContain("no price limit");
      expect(notes).toContain("3% above");
      expect(notes).toContain("7 fills of at most 28.571429 USDT");
      expect(b.described.rows.map((r) => r.key)).toEqual(["total", "limit", "each", "gap", "ends"]);
    });
  }

  it("a sell plan sets its default limit below today's price", () => {
    const b = ok("sell 7 WHSK over a week");
    expect(numeric(b.rule.limitTick, true)).toBeLessThanOrEqual(0.0142 * 0.97 * 1.0002);
    expect(numeric(b.rule.limitTick, true)).toBeGreaterThanOrEqual(0.0142 * 0.97 * 0.9998 * 0.9998);
    expect(b.notes.map((n) => n.en).join(" ")).toContain("3% below");
  });

  it("a stated margin below today's price is the stricter side for a buy", () => {
    const b = ok("buy 50 USDT of WHSK 2.5% below the current price");
    expect(numeric(b.rule.limitTick, true)).toBeLessThanOrEqual(0.0142 * 0.975);
    expect(b.notes.map((n) => n.en).join(" ")).toContain("2.5% below");
  });

  it("slices a plan by its own count, and by the period when none is said", () => {
    expect(ok("buy 90 USDT of WHSK over 3 days in 6 parts").rule).toMatchObject({
      maxPerFill: 15_000_000n,
      minInterval: 43_200,
    });
    expect(defaultSlices(604_800)).toBe(7);
    expect(defaultSlices(259_200)).toBe(3);
    expect(defaultSlices(2_592_000)).toBe(30);
    expect(defaultSlices(86_400)).toBe(12);
    expect(defaultSlices(3_600)).toBe(2);
  });

  it("an explicit end date is kept, and a plan keeps its extra day unless one is said", () => {
    expect(ok("buy 20 USDT of WHSK under 0.015 for 3 days").rule.expiry).toBe(BigInt(NOW + 3 * 86_400));
    expect(ok("buy 70 USDT of WHSK under 0.015 over 3 days for 10 days").rule.expiry).toBe(BigInt(NOW + 10 * 86_400));
  });

  it("tells the owner when their price is held to a nearby step", () => {
    const b = ok("buy 20 USDT of WHSK under 0.015");
    expect(b.notes.map((n) => n.en).join(" ")).toContain("You said 0.015");
  });

  it("says whether the pool's price is already inside the limit", () => {
    expect(
      ok("buy 20 USDT of WHSK under 0.02")
        .notes.map((n) => n.en)
        .join(" "),
    ).toContain("already inside");
    expect(
      ok("buy 20 USDT of WHSK under 0.01")
        .notes.map((n) => n.en)
        .join(" "),
    ).toContain("nothing fills until it comes down");
    expect(
      ok("sell 1 WHSK above 0.01")
        .notes.map((n) => n.en)
        .join(" "),
    ).toContain("already inside");
    expect(
      ok("sell 1 WHSK above 0.02")
        .notes.map((n) => n.en)
        .join(" "),
    ).toContain("until it comes up");
    expect(ok("buy 20 USDT of WHSK under 0.015").now?.value.en).toBe("0.014199 USDT per WHSK");
  });

  it("warns when a fill is larger than the mandate allows one trade to be", () => {
    const b = ok("buy 800 USDT of WHSK under 0.015");
    expect(b.notes.map((n) => n.en).join(" ")).toContain("at most 500 USDT");
  });

  it("says when new buys are paused", () => {
    expect(
      ok("buy 20 USDT of WHSK under 0.015", facts({ entriesPaused: true }))
        .notes.map((n) => n.en)
        .join(" "),
    ).toContain("paused");
  });

  it("finds the pool by the symbol among several", () => {
    const f = facts({}, [pool({ symbol: "WBTC", pool: POOL_B, assetDecimals: 8 }), pool()]);
    expect(ok("buy 20 USDT of WHSK under 0.015", f).rule.pool).toBe(pool().pool);
    expect(ok("buy 20 USDT of whsk under 0.015", f).rule.pool).toBe(pool().pool);
  });

  it("builds Korean words too", () => {
    const b = ok("WHSK를 0.015 이하에서 20 USDT 매수");
    expect(b.described.words.ko).toContain("WHSK 매수: 최대 20 USDT");
    expect(b.described.words.ko).toContain("이하(수수료 포함)일 때만");
    expect(
      ok("일주일 동안 200 USDT로 WHSK 분할 매수")
        .notes.map((n) => n.ko)
        .join(" "),
    ).toContain("7번");
  });
});

describe("what cannot be built is said in plain words", () => {
  it("an asset the vault does not list", () => {
    expect(why("buy 20 USDT of DOGE under 0.015")).toBe("I do not know an asset called DOGE. This vault lists WHSK.");
  });
  it("no asset at all", () => {
    expect(why("buy 20 USDT")).toContain("Which asset?");
  });
  it("no amount", () => {
    expect(why("buy WHSK under 0.015")).toContain("A buy rule is sized in USDT");
    expect(why("sell WHSK above 70")).toContain("A sell rule is sized in WHSK");
  });
  it("an amount with no unit", () => {
    expect(why("buy 20 of WHSK under 0.015")).toContain("20 of what?");
  });
  it("the wrong unit for the side", () => {
    expect(why("buy 20 WHSK under 0.015")).toContain("sized in USDT, not in WHSK");
    expect(why("sell 20 USDT of WHSK above 70")).toContain("sized in WHSK, not in USDT");
  });
  it("another quote token", () => {
    expect(why("buy 20 USDC of WHSK under 0.015")).toContain("quote token is USDT, not USDC");
  });
  it("more decimals than the token has", () => {
    expect(why("buy 20.1234567 USDT of WHSK under 0.015")).toContain("too fine");
  });
  it("a zero amount", () => {
    expect(why("buy 0 USDT of WHSK under 0.015")).toContain("zero");
  });
  it("a pool that is sell-only or off", () => {
    expect(why("buy 20 USDT of WHSK under 0.015", facts({}, [pool({ sellOnly: true })]))).toContain("sell only");
    expect(why("sell 1 WHSK above 70", facts({}, [pool({ enabled: false })]))).toContain("switched off");
    // a sell-only pool can still be sold from
    expect(build("sell 1 WHSK above 70", facts({}, [pool({ sellOnly: true })])).ok).toBe(true);
  });
  it("a limit that needs a price the pool could not give", () => {
    expect(why("buy 200 USDT of WHSK over a week", facts({}, [pool({ tick: null })]))).toContain(
      "could not read WHSK's pool price",
    );
    // with a price said, the pool's price is not needed
    expect(build("buy 20 USDT of WHSK under 0.015", facts({}, [pool({ tick: null })])).ok).toBe(true);
  });
  it("a plan too small to cut up, or too short", () => {
    expect(why("buy 0.000003 USDT of WHSK over a week")).toContain("too small to cut into 7 pieces");
    expect(why("buy 20 USDT of WHSK over 1 hour in 9000 parts")).toContain("between 2 and 1000");
    expect(why("buy 20 USDT of WHSK over 5 minutes in 400 parts")).toContain("too short");
  });
});

describe("the figures the card shows", () => {
  it("reads a price exactly and shows it to six digits, the way the sentence needs", () => {
    const p = L("0.0149982");
    expect(priceText(p, 6, 18, "up")).toBe("0.0149982");
    expect(priceText(L("0.01499821"), 6, 18, "up")).toBe("0.0149983");
    expect(priceText(L("0.01499821"), 6, 18, "down")).toBe("0.0149982");
    expect(priceText(L("70"), 6, 18, "down")).toBe("70");
    expect(priceText(L("1234.5678"), 6, 18, "nearest")).toBe("1,234.57");
    expect(priceText(L("1000000"), 6, 18, "nearest")).toBe("1,000,000");
  });
  it("moves a price by a percent exactly, and never to zero", () => {
    const p = L("100");
    expect(comparePrice(movePrice(p, "3", "up") ?? p, L("103"))).toBe(0);
    expect(comparePrice(movePrice(p, "2.5", "down") ?? p, L("97.5"))).toBe(0);
    expect(movePrice(p, "100", "down")).toBeNull();
  });
  it("writes amounts exactly", () => {
    expect(plainUnits(28_571_429n, 6)).toBe("28.571429");
    expect(plainUnits(50_000_000_000_000_000n, 18)).toBe("0.05");
    expect(plainUnits(1_000_000_000n, 6)).toBe("1,000");
  });
  it("describes a stored rule from its terms alone", () => {
    const b = ok("buy 20 USDT of WHSK under 0.015");
    const d = describeRule(b.rule, pool(), { symbol: "USDT", decimals: 6 });
    expect(d.words).toEqual(b.described.words);
    expect(d.rows.find((r) => r.key === "ends")?.value.en).toBe("2027-01-22 08:00 UTC");
  });
});
