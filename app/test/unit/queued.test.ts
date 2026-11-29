// PRD C5': a queued change is shown in the state the vault would find it in (VaultAdmin.applyLoosening, applyPool):
// waiting before its time, ready within seven days after, expired after that, superseded when a later change moved the
// version past it; and each carries the vault's own apply and cancel calls.
import { describe, expect, it } from "vitest";
import { decodeFunctionData } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { Mandate } from "../../src/lib/controls/mandate";
import { APPLY_WINDOW_S, queuedChanges, stateText, whenText } from "../../src/lib/controls/queued";

const E18 = 10n ** 18n;
const VAULT = "0x58767cdfc12aa4b289f2cb330b35960058db58fa" as const;
const POOL = "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab" as const;
const CUR: Mandate = {
  version: 3n,
  expiry: 1_798_471_282n,
  maxTradeQuote: 15n * E18,
  dailyNotionalQuote: 100n * E18,
  dailyCostQuote: 2n * E18,
  maxTradesPerDay: 10,
  cooldown: 600,
  maxAssetBps: 4500,
  minCashBps: 4750,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 250,
  minTradeProbBps: 5500,
  stopLossBps: 300,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7200,
  closeOnHalt: true,
};
const AT = 1_795_931_382;
const queued = (version: bigint) => ({ mandate: { ...CUR, version, maxTradeQuote: 20n * E18 }, at: AT });

describe("queued changes", () => {
  it("is waiting, then ready, then expired, by the vault's clock", () => {
    for (const [now, state] of [
      [AT - 1, "waiting"],
      [AT, "ready"],
      [AT + APPLY_WINDOW_S, "ready"],
      [AT + APPLY_WINDOW_S + 1, "expired"],
    ] as const) {
      const [q] = queuedChanges({ now, mandate: CUR, queuedMandate: queued(4n), queuedPool: null }, VAULT);
      expect(q?.state, String(now)).toBe(state);
    }
  });

  it("is superseded when the vault's version has moved past it, whatever the time", () => {
    const [q] = queuedChanges(
      { now: AT + 10, mandate: { ...CUR, version: 4n }, queuedMandate: queued(4n), queuedPool: null },
      VAULT,
    );
    expect(q?.state).toBe("superseded");
    expect(stateText(q!, AT + 10).en).toContain("will not apply it");
  });

  it("lists what the queued mandate changes, and carries the vault's own calls", () => {
    const [q] = queuedChanges({ now: AT - 60, mandate: CUR, queuedMandate: queued(4n), queuedPool: null }, VAULT);
    if (q?.kind !== "mandate") throw new Error("expected a mandate");
    expect(q.changes).toEqual([{ field: "maxTradeQuote", from: 15n * E18, to: 20n * E18, looser: true }]);
    expect(decodeFunctionData({ abi: mandateVaultAbi, data: q.apply.data }).functionName).toBe("applyLoosening");
    expect(decodeFunctionData({ abi: mandateVaultAbi, data: q.cancel.data }).functionName).toBe("cancelLoosening");
    expect(q.apply.to).toBe(VAULT);
    expect(stateText(q, AT - 60).en).toBe(
      "Can be applied from 2026-11-29 05:49 UTC, in 1 minute. You can cancel it until then.",
    );
    expect(stateText(q, AT - 60).ko).toContain("1분 뒤");
  });

  it("shows a queued pool with applyPool and cancelPool", () => {
    const [q] = queuedChanges(
      {
        now: AT + 5,
        mandate: CUR,
        queuedMandate: null,
        queuedPool: { pool: POOL, symbol: "WHSK", minLiquidity: 1n, at: AT },
      },
      VAULT,
    );
    expect(q).toMatchObject({ kind: "pool", symbol: "WHSK", state: "ready" });
    expect(decodeFunctionData({ abi: mandateVaultAbi, data: q!.apply.data }).functionName).toBe("applyPool");
    expect(decodeFunctionData({ abi: mandateVaultAbi, data: q!.cancel.data }).functionName).toBe("cancelPool");
  });

  it("lists nothing when nothing is queued", () => {
    expect(queuedChanges({ now: AT, mandate: CUR, queuedMandate: null, queuedPool: null }, VAULT)).toEqual([]);
  });

  it("says when, absolutely and from now", () => {
    expect(whenText(AT + 7_200, AT).en).toBe("2026-11-29 07:49 UTC, in 2 hours");
    expect(whenText(AT - 86_400 * 3, AT).en).toBe("2026-11-26 05:49 UTC, 3 days ago");
  });
});
