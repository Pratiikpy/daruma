/**
 * X6 (PRD T9): the rule card's cost figures are the core's to the unit. The fixture is written by the core's own tests
 * (`core/tests/test_plan_cost.py`) from its implementation; the app's port must reproduce every figure from the same
 * inputs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bps, planCost, weiInQuote } from "../../src/lib/rules/cost";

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
});
