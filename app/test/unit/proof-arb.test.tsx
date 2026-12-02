// The proof's arbitrage section in each of its states: no executor, unreadable events, none yet, and completed ones.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ArbSection } from "../../src/app/proof/ArbSection";
import type { Arbitrage } from "../../src/server/arbitrages";

const EXECUTOR = "0xD42912755319665397FF090fBB63B1a31aE87Cee" as const;
const one: Arbitrage = {
  tx: `0x${"96".repeat(32)}`,
  block: 30_751_017n,
  asset: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
  buyPool: "0xf8365695CCC4fcA53241D7d42BBdc3B2e7d43AE4",
  sellPool: "0x340BdFC78724b3C4e28385462d9A36d469AD047B",
  amountIn: 12_825_650n,
  assetAmount: 1n,
  profit: 7_046_930n,
};
const render = (p: Partial<Parameters<typeof ArbSection>[0]>, lang: "en" | "ko" = "en") =>
  renderToStaticMarkup(
    <ArbSection
      chainId={177}
      executor={EXECUTOR}
      arbs={[]}
      why={null}
      quoteSymbol="USDT"
      quoteDecimals={6}
      lang={lang}
      {...p}
    />,
  );

describe("the proof's arbitrage section", () => {
  it("says plainly when no executor is deployed", () => {
    expect(render({ executor: null, arbs: null })).toContain("No arbitrage executor is deployed for this vault yet");
  });

  it("says the events could not be read, with the reason", () => {
    expect(render({ arbs: null, why: "HTTP 429" })).toContain("could not be read (HTTP 429)");
  });

  it("says none yet, with the bar the agent holds and the executor linked", () => {
    const html = render({});
    expect(html).toContain("None yet.");
    expect(html).toContain("clears gas by half again");
    expect(html).toContain(`/address/${EXECUTOR}`);
  });

  it("lists each one with its exact profit and a link to its transaction, and the total", () => {
    const html = render({ arbs: [one, { ...one, tx: `0x${"ab".repeat(32)}`, profit: 1n }] });
    expect(html).toContain("2 completed, 7.046931 USDT booked in all.");
    expect(html).toContain("+7.04693 USDT");
    expect(html).toContain("+0.000001 USDT");
    expect(html).toContain(`/tx/${one.tx}`);
    expect(html).toContain("30,751,017");
    expect(html).toContain("HyperIndex");
    expect(html).toContain("WoofSwap");
  });

  it("speaks Korean", () => {
    expect(render({ arbs: [one] }, "ko")).toContain("1건 완료, 총 7.04693 USDT 적립");
  });

  it("rounds an 18-decimal quote token to what a phone can show, the exact amount in its title (QA 2026-12-02)", () => {
    const html = render({
      chainId: 133,
      quoteDecimals: 18,
      arbs: [{ ...one, amountIn: 6_588101537063411246n, profit: 108985986179136581n }],
    });
    expect(html).toContain("1 completed, 0.108986 USDT booked in all.");
    expect(html).toContain(">6.5881 USDT<");
    expect(html).toContain('title="6.588101537063411246 USDT"');
    expect(html).toContain('title="0.108985986179136581 USDT"');
  });
});
