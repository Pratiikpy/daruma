// PRD C5 and C5': each of the four controls said several ways in English and in Korean yields the right intent with
// no model; refusals are refused; anything else is unknown rather than guessed.
import { describe, expect, it } from "vitest";
import { parse, readNumber } from "../../src/lib/controls/parse";
import { CASES } from "../fixture/sets";

describe("the settings parser", () => {
  it.each(CASES)("%s", (text, want) => {
    expect(parse(text)).toEqual(want);
  });

  it("covers each of the four controls at least three ways in each language", () => {
    const hangul = /[가-힣]/;
    for (const control of ["size", "frequency", "risk", "assets"]) {
      for (const korean of [false, true]) {
        const n = CASES.filter(([text, intent]) => {
          const c = intent.kind === "asset" ? "assets" : "control" in intent ? intent.control : null;
          return c === control && hangul.test(text) === korean;
        }).length;
        expect(n, `${control} ${korean ? "Korean" : "English"}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("reads numbers as written, never rounding", () => {
    expect(readNumber("1,000")).toBe("1000");
    expect(readNumber("12,5")).toBe("12.5");
    expect(readNumber("0.10")).toBe("0.10");
    expect(readNumber("세")).toBe("3");
    expect(readNumber("an")).toBe("1");
    expect(readNumber("1e9")).toBeNull();
  });

  it("refuses an over-long message instead of scanning it", () => {
    expect(parse("max 25 a trade ".repeat(30))).toEqual({ kind: "unknown" });
  });
});
