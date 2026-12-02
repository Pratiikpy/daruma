/**
 * X6 (PRD T9): the rule card's cost figures are the core's to the unit. The fixture is written by the core's own tests
 * (`core/tests/test_plan_cost.py`) from its implementation; the app's port must reproduce every figure from the same
 * inputs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bps, costRows, planCost, weiInQuote } from "../../src/lib/rules/cost";

interface Case {
  name: string;
  buy: boolean;
  assetIsToken0: boolean;
  fills: { block: number; tx: string; amountIn: string; amountOut: string; refTick: number; gasQuote: string }[];
  oneSwap: { block: number; amountOut: string | null; why: string };
  want: {
    spent: string;
    received: string;
    gasQuote: string;
    vsReference: string;
    vsReferenceBps: string;
    vsOneSwap: string | null;
    vsOneSwapBps: string | null;
  };
}

const cases = JSON.parse(readFileSync(join(__dirname, "..", "fixture", "plan-cost.json"), "utf8")) as readonly Case[];

describe("a rule's cost, as the core computes it", () => {
  it("has cases to check", () => expect(cases.length).toBeGreaterThanOrEqual(3));
  for (const c of cases)
    it(c.name, () => {
      const got = planCost(
        c.buy,
        c.assetIsToken0,
        c.fills.map((f) => ({
          ...f,
          amountIn: BigInt(f.amountIn),
          amountOut: BigInt(f.amountOut),
          gasQuote: BigInt(f.gasQuote),
        })),
        { ...c.oneSwap, amountOut: c.oneSwap.amountOut === null ? null : BigInt(c.oneSwap.amountOut) },
      );
      expect({
        spent: got.spent.toString(),
        received: got.received.toString(),
        gasQuote: got.gasQuote.toString(),
        vsReference: got.vsReference.toString(),
        vsReferenceBps: got.vsReferenceBps,
        vsOneSwap: got.vsOneSwap === null ? null : got.vsOneSwap.toString(),
        vsOneSwapBps: got.vsOneSwapBps,
      }).toEqual({
        spent: c.want.spent,
        received: c.want.received,
        gasQuote: c.want.gasQuote,
        vsReference: c.want.vsReference,
        vsReferenceBps: c.want.vsReferenceBps,
        vsOneSwap: c.want.vsOneSwap,
        vsOneSwapBps: c.want.vsOneSwapBps,
      });
    });

  it.each([
    [1n, 3n, "3333.33"],
    [-5n, 10_000n, "-5.00"],
    [1n, 20_000n, "0.50"],
    [3n, 20_000n, "1.50"],
    [0n, 0n, "0.00"],
    [-1n, 20_000n, "-0.50"],
    [-1n, 2_000_000n, "0.00"],
    [-3n, 2_000_000n, "-0.02"],
  ])("basis points of %s in %s round half to even: %s", (part, whole, want) => {
    expect(bps(part, whole)).toBe(want);
  });

  it("values gas as a cost, rounded up, whichever side WHSK is on", () => {
    const sqrt = 79228162514264337593543950336n; // price 1
    expect(weiInQuote(10n, sqrt, true)).toBe(10n);
    expect(weiInQuote(10n, sqrt, false)).toBe(10n);
    expect(weiInQuote(1n, sqrt * 2n, false)).toBe(1n); // a quarter, rounded up
    expect(weiInQuote(1n, sqrt / 2n, true)).toBe(1n);
  });

  it("refuses a rule with no fills", () => {
    expect(() => planCost(true, false, [], { block: 1, amountOut: 1n, why: "" })).toThrow();
  });

  it("says the direction in words and the basis points without a sign that contradicts them", () => {
    const fill = {
      block: 2,
      tx: "0x",
      amountIn: 10n ** 18n,
      amountOut: 10n ** 16n,
      refTick: -42_101,
      gasQuote: 10n ** 16n,
    };
    const c = planCost(true, false, [fill, { ...fill, block: 3 }], { block: 1, amountOut: 2n * 10n ** 16n, why: "" });
    const rows = costRows(c, { symbol: "USDT", decimals: 18 }, { symbol: "WHSK", decimals: 18 });
    const one = rows.find((r) => r.key === "one");
    expect(c.vsOneSwap !== null && c.vsOneSwap < 0n).toBe(true);
    expect(one?.value.en).toMatch(/more than one swap would have cost \(\d+\.\d\d bp\)$/);
    expect(one?.value.ko).not.toContain("-");
    expect(rows.find((r) => r.key === "gas")?.value.en).toBe("0.02 USDT");
  });
});
