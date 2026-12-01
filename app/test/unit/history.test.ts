// F7b, M3: the agent's tightening keeps the owner's version number, so the history of the limits orders its rows by
// where they happened on chain, compares each mandate with the one in force before it, and shows a tightening as the
// agent's own row.
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import type { Mandate } from "../../src/lib/controls/mandate";
import { buildHistory, type Applied, type HistoryRow } from "../../src/lib/limits/history";

const E18 = 10n ** 18n;
const V1: Mandate = {
  version: 1n,
  expiry: 1_798_471_282n,
  maxTradeQuote: 20n * E18,
  dailyNotionalQuote: 100n * E18,
  dailyCostQuote: 2n * E18,
  maxTradesPerDay: 10,
  cooldown: 600,
  maxAssetBps: 6000,
  minCashBps: 3000,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 500,
  minTradeProbBps: 5500,
  stopLossBps: 500,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7200,
  closeOnHalt: true,
};
const tx = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

function applied(block: bigint, logIndex: number, mandate: Mandate, tightening: number | null): Applied {
  return {
    kind: "applied",
    version: mandate.version,
    tightening,
    logIndex,
    hash: tx(Number(block) * 10 + logIndex),
    block,
    time: Number(block) * 2,
    tx: tx(Number(block)),
    mandate,
    changes: null,
  };
}

describe("the history of the limits", () => {
  const v2: Mandate = { ...V1, version: 2n, maxTradeQuote: 15n * E18 };
  const narrowed: Mandate = { ...v2, maxTradeQuote: 10n * E18 };
  const narrowedAgain: Mandate = { ...v2, maxTradeQuote: 8n * E18 };
  const v3: Mandate = { ...V1, version: 3n, maxTradeQuote: 9n * E18 };
  const rows: HistoryRow[] = [
    // given out of order, as logs from several pages may be
    applied(300n, 0, v3, null),
    applied(100n, 0, V1, null),
    applied(250n, 4, narrowedAgain, 2),
    applied(250n, 1, narrowed, 1),
    applied(200n, 0, v2, null),
  ];
  const history = buildHistory(rows) as Applied[];

  it("orders rows newest first by block and position in it, never by version", () => {
    expect(history.map((r) => [r.block, r.logIndex])).toEqual([
      [300n, 0],
      [250n, 4],
      [250n, 1],
      [200n, 0],
      [100n, 0],
    ]);
  });

  it("shows the agent's narrowing under the owner's version, compared with the mandate in force before it", () => {
    const [third, second, first] = [history[0], history[1], history[2]];
    expect(first?.tightening).toBe(1);
    expect(first?.version).toBe(2n);
    expect(first?.changes).toEqual([{ field: "maxTradeQuote", from: 15n * E18, to: 10n * E18, looser: false }]);
    expect(second?.tightening).toBe(2);
    expect(second?.changes).toEqual([{ field: "maxTradeQuote", from: 10n * E18, to: 8n * E18, looser: false }]);
    // the owner's next version is compared with the agent's last narrowing, the mandate it replaced
    expect(third?.tightening).toBeNull();
    expect(third?.version).toBe(3n);
    expect(third?.changes?.find((c) => c.field === "maxTradeQuote")).toEqual({
      field: "maxTradeQuote",
      from: 8n * E18,
      to: 9n * E18,
      looser: true,
    });
  });
});
