// The history of the limits draws its newest few versions and offers the rest (F4b): a vault with dozens of versions
// put hundreds of elements on the page. Everything stays reachable by the button, in both languages.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FIRST_ENTRIES, History } from "../../src/client/limits/History";
import type { Facts } from "../../src/client/limits/shared";

const versions = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    kind: "applied" as const,
    version: String(n - i),
    tx: `0x${(i + 1).toString(16).padStart(64, "0")}`,
    block: String(1_000 + n - i),
    time: 1_700_000_000 + (n - i) * 60,
    changes: null,
  }));
const facts = (n: number): Facts =>
  ({ chainId: 133, quoteDecimals: 6, quoteSymbol: "USDT", history: versions(n) }) as unknown as Facts;
const items = (html: string): number => (html.match(/<li>/g) ?? []).length;

describe("History", () => {
  it("draws the newest entries and a button for the rest when there are more than it draws at once", () => {
    const html = renderToStaticMarkup(<History f={facts(31)} lang="en" />);
    expect(items(html)).toBe(FIRST_ENTRIES);
    expect(html).toContain("Version 31 applied");
    expect(html).not.toContain("Version 26 applied");
    expect(html).toContain("Show all 31 entries");
    expect(html).toContain("Showing the newest 5 of 31.");
  });
  it("says it in Korean on a Korean page", () => {
    const html = renderToStaticMarkup(<History f={facts(31)} lang="ko" />);
    expect(html).toContain("31건 모두 보기");
    expect(html).toContain("최신 5건 / 전체 31건을 보여 줍니다.");
  });
  it("draws everything, with no button, when there is no more than it draws at once", () => {
    for (const n of [1, FIRST_ENTRIES]) {
      const html = renderToStaticMarkup(<History f={facts(n)} lang="en" />);
      expect(items(html)).toBe(n);
      expect(html).not.toContain("Show all");
    }
  });
  it("says there is no history when there is none", () => {
    expect(renderToStaticMarkup(<History f={facts(0)} lang="en" />)).toContain("No history yet.");
  });
});
