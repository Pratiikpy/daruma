// An amount as a person reads it (QA 2026-12-02): exact for six decimals or fewer; beyond that four decimals from one
// whole unit up and six significant digits below, half up, never the eighteen raw decimals that broke a phone layout.
import { describe, expect, it } from "vitest";
import { exact, readable } from "../../src/lib/figures";

const E18 = 10n ** 18n;

describe("readable", () => {
  it.each([
    [3_389715816344781689n, 18, "3.3897"],
    [6_588101537063411246n, 18, "6.5881"],
    [108985986179136581n, 18, "0.108986"],
    [70826518181300606n, 18, "0.0708265"],
    [59364948615987125n, 18, "0.0593649"],
    [4n * E18, 18, "4"],
    [2n * E18 + E18 / 2n, 18, "2.5"],
    [1_234_567n * E18, 18, "1,234,567"],
    [0n, 18, "0"],
    [1n, 18, "0.000000000000000001"],
    [-35189222236691680n, 18, "−0.0351892"],
    [12_345_678n, 6, "12.345678"],
    [7_046_930n, 6, "7.04693"],
    [999_999_999_999_999_999n, 18, "1"],
    [7n, 0, "7"],
  ])("%s with %s decimals reads %s", (v, d, want) => {
    expect(readable(v, d)).toBe(want);
  });

  it("keeps the exact amount for a title", () => {
    expect(exact(3_389715816344781689n, 18)).toBe("3.389715816344781689");
    expect(exact(4n * E18, 18)).toBe("4");
    expect(exact(-5n, 1)).toBe("−0.5");
  });
});
