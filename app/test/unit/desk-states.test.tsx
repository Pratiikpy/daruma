// PRODUCT 9 for the desk, rendered: when every pool stands down the spread watch says no gap pays, with the largest gap
// and its cost; when the signed record cannot be read or verified the feed says it could not load decisions and offers
// Retry; a record that is simply not served here is said as that, without Retry.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Feed } from "../../src/client/desk/Feed";
import type { Facts } from "../../src/client/desk/shared";
import { Spread } from "../../src/client/desk/Spread";
import type { SpreadView } from "../../src/server/desk";

const row = (world: string, premium: string, roundTrip: string, action: string) => ({
  pool: `0x${world}`,
  world,
  premium_bps: premium,
  round_trip_bps: roundTrip,
  edge_buy_bps: "-10",
  edge_sell_bps: "-20",
  edge_buy_worst_bps: "-50",
  edge_sell_worst_bps: "-60",
  pool_mid: "1",
  world_mid: "1",
  world_state: "ok",
  size_quote: "20",
  buy: { fee_bps: "30", impact_bps: "1", gas_bps: "12" },
  sell: { fee_bps: "30", impact_bps: "1", gas_bps: "12" },
  causes: ["unknown"],
  action,
  hypothesis: { outcome: "insufficient data" },
});

const view = (rows: Record<string, unknown>[]): SpreadView => ({
  frame: "ab".repeat(32),
  atMs: 1_800_000_000_000,
  block: 1,
  rows,
  skipped: [],
  registry: { verified: true },
});

describe("the spread watch when nothing pays", () => {
  it("says so, with the largest gap and its cost", () => {
    const html = renderToStaticMarkup(
      <Spread
        view={view([row("HSK", "-40", "85", "stand down"), row("ETH", "70", "94", "stand down")])}
        why={null}
        lang="en"
        nowMs={1_800_000_010_000}
        staleMs={180_000}
      />,
    );
    expect(html).toContain(
      "No gap is larger than the cost of trading it. The largest is WETH / USDT: 70 bp against a round trip of 94 bp.",
    );
  });

  it("does not say it when a pool is worth watching", () => {
    const html = renderToStaticMarkup(
      <Spread
        view={view([row("ETH", "130", "94", "watch")])}
        why={null}
        lang="en"
        nowMs={1_800_000_010_000}
        staleMs={180_000}
      />,
    );
    expect(html).not.toContain("No gap is larger");
  });
});

const facts = (recordWhy: string | null): Facts =>
  ({
    card: { chainId: 133, quoteDecimals: 18, quoteSymbol: "USDT", positions: [] },
    decisions: null,
    recordWhy,
    createdAt: 1_799_990_000,
    pools: {},
  }) as unknown as Facts;

describe("the decisions feed's states", () => {
  it("says it could not load decisions, with Retry, when the record cannot be read or verified", () => {
    const html = renderToStaticMarkup(
      <Feed
        f={facts("the signed record could not be read or did not verify")}
        lang="en"
        now={1_800_000_000}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain("Could not load decisions");
    expect(html).toContain("Retry");
  });

  it("says plainly when the record is not served here, without a Retry that could not help", () => {
    const html = renderToStaticMarkup(
      <Feed
        f={facts("the agent's signed record is not available here")}
        lang="en"
        now={1_800_000_000}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain("not available here");
    expect(html).not.toContain("Retry");
  });
});
