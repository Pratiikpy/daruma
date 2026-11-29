// Z5: the twin in words, on the view the core wrote from the recorded mainnet frames (frozen as a fixture).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caveat, headline, headlineLines, recordLine, refusedLine, type TwinView } from "../../src/lib/twin";

const VIEW = JSON.parse(readFileSync(join(__dirname, "..", "fixture", "twin.json"), "utf8")) as TwinView;

describe("the twin in words", () => {
  it("heads with the registered setting that fired most, and says the record's size", () => {
    const top = headline(VIEW);
    expect(top).not.toBeNull();
    const most = Math.max(...VIEW.rows.map((r) => r.signals));
    expect(top?.signals).toBe(most);
    expect(recordLine(VIEW, "en")).toContain(`On ${VIEW.frames} recorded one-minute frames`);
    expect(recordLine(VIEW, "ko")).toMatch(/[가-힣]/);
  });

  it("states the unchecked and the governed results, the refusals by gate and the band, as the view holds them", () => {
    const top = headline(VIEW);
    if (top === null) return;
    const [rule, governed, randomLine, kept] = headlineLines(top, "en");
    expect(rule).toContain(`fired ${top.signals} times`);
    expect(rule).toContain(`${Math.abs(Number(top.ungoverned.profit)).toFixed(2)} USDT`);
    expect(governed).toContain(`traded ${top.governed.trades} times`);
    expect(governed).toContain(refusedLine(top, "en"));
    // on this record the random entries all came to the same result: said as one figure
    if (top.band !== null) expect(randomLine).toContain("whichever frames they took");
    const wide = headlineLines({ ...top, band: ["-3.10", "-2.80", "-2.40"] }, "en")[2];
    expect(wide).toBe(
      "The same number of entries at random frames made between −3.10 USDT and −2.40 USDT (5th to 95th percentile).",
    );
    expect(kept ?? randomLine).toContain("prevented");
    for (const l of headlineLines(top, "ko")) expect(l).toMatch(/[가-힣]/);
  });

  it("names the gates that refused, most first", () => {
    expect(
      refusedLine(
        {
          hypothesis: "below-world-hsk",
          thresholdBps: 25,
          holdS: 300,
          signals: 21,
          ungoverned: { trades: 21, profit: "-2.8" },
          governed: { trades: 6, profit: "-0.26", narrowed: 6, refusedBy: { "12": 1, "8": 14 } },
          preventedLoss: "2.5",
          forgoneGain: "0",
          band: null,
        },
        "en",
      ),
    ).toBe("refused 14 by the frequency gate, 1 by the edge gate");
  });

  it("says plainly what so short a record cannot show", () => {
    expect(caveat(VIEW, "en")).toContain("far too short");
  });
});
