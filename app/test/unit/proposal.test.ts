// PRD C5, C5', C6: an intent becomes a proposal with exact numbers and the vault's own route (tightening signed and
// applied at once, loosening queued with its delay); every contract error has a sentence in both languages.
import { describe, expect, it } from "vitest";
import { encodeErrorResult } from "viem";
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { invalid, looserField, type Mandate } from "../../src/lib/controls/mandate";
import { parse } from "../../src/lib/controls/parse";
import { propose, toUnits, type Proposal, type VaultState } from "../../src/lib/controls/proposal";
import { explainRevert, SENTENCES } from "../../src/lib/controls/errors";

const E18 = 10n ** 18n;

// the testnet vault's initial mandate (deployments/133.json)
const MANDATE: Mandate = {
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

const POOL = "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab" as const;
const STATE: VaultState = {
  mandate: MANDATE,
  nav: 78n * E18,
  quoteDecimals: 18,
  quoteSymbol: "USDT",
  assets: [{ symbol: "WHSK", pool: POOL, enabled: true, sellOnly: false, minLiquidity: 1000n }],
  loosenDelay: 3600,
  queued: null,
  entriesPaused: false,
};

const ok = (p: Proposal) => {
  if (!p.ok) throw new Error(`expected a proposal, got: ${p.reason.en}`);
  return p;
};

describe("proposals", () => {
  it("a smaller largest trade is a tightening: signed, applied at once, exact units", () => {
    const p = ok(propose(parse("max 12.5 a trade"), STATE));
    expect(p.route.kind).toBe("sign");
    expect(p.changes).toEqual([{ field: "maxTradeQuote", from: 20n * E18, to: 125n * 10n ** 17n, looser: false }]);
    if (p.route.kind === "sign") expect(p.route.mandate.version).toBe(2n);
  });

  it("a larger largest trade is a loosening: queued for the vault's delay, and says so in both languages", () => {
    const p = ok(propose(parse("한 번에 50 USDT까지"), STATE));
    expect(p.route).toMatchObject({ kind: "queue", waitSeconds: 3600 });
    expect(p.changes[0]).toMatchObject({ field: "maxTradeQuote", to: 50n * E18, looser: true });
    const wait = p.notes.find((n) => n.en.includes("waits"));
    expect(wait?.en).toContain("waits 1 hour");
    expect(wait?.ko).toContain("1시간");
    // the agent cannot narrow limits while a loosening waits (VaultAdmin.tighten, LooseningPending)
    expect(p.notes.some((n) => n.en.startsWith("While it waits, and for seven days after"))).toBe(true);
  });

  it("says what a new change does to one already queued, rightly for each route (independent review)", () => {
    const queued: VaultState = { ...STATE, queued: { version: 2n, at: 1_795_931_382 } };
    const tighter = ok(propose(parse("max 10 a trade"), queued));
    expect(tighter.notes.some((n) => n.en.includes("can no longer be applied"))).toBe(true);
    const looser = ok(propose(parse("max 50 a trade"), queued));
    expect(looser.notes.some((n) => n.en.includes("replaces the change you queued earlier"))).toBe(true);
    expect(looser.notes.some((n) => n.en.includes("can no longer be applied"))).toBe(false);
    expect(new Set(looser.notes.map((n) => n.en)).size).toBe(looser.notes.length);
  });

  it("“be more careful” lists every number it would change, all tighter", () => {
    const p = ok(propose(parse("I'm worried about a crash"), STATE));
    expect(p.route.kind).toBe("sign");
    expect(Object.fromEntries(p.changes.map((c) => [c.field, c.to]))).toEqual({
      dailyLossBps: 250,
      stopLossBps: 250,
      maxAssetBps: 4500,
      minCashBps: 4750,
    });
    expect(p.changes.every((c) => !c.looser)).toBe(true);
  });

  it("a step in one direction never moves a field the other way (independent review, 2026-11-29)", () => {
    // daily loss 0.3% and a 0.8% stop are already below the step's floors: "more careful" must not raise them
    const tight: VaultState = { ...STATE, mandate: { ...MANDATE, dailyLossBps: 30, stopLossBps: 80 } };
    const p = ok(propose(parse("be more careful"), tight));
    expect(p.route.kind).toBe("sign");
    expect(p.changes.map((c) => c.field)).not.toContain("dailyLossBps");
    expect(p.changes.map((c) => c.field)).not.toContain("stopLossBps");
    expect(p.changes.every((c) => !c.looser)).toBe(true);
    // a daily loss of 0 is the strictest there is, and stays
    const zero = ok(propose(parse("be more careful"), { ...STATE, mandate: { ...MANDATE, dailyLossBps: 0 } }));
    expect(zero.changes.map((c) => c.field)).not.toContain("dailyLossBps");
    // "more risk" never tightens: a daily loss above the step's cap is left alone
    const wide = ok(propose(parse("be more aggressive"), { ...STATE, mandate: { ...MANDATE, dailyLossBps: 3000 } }));
    expect(wide.changes.map((c) => c.field)).not.toContain("dailyLossBps");
    expect(wide.changes.every((c) => c.looser)).toBe(true);
    // when nothing would move, it says so instead of proposing nothing
    const floor: Mandate = { ...MANDATE, dailyLossBps: 0, stopLossBps: 50, maxAssetBps: 0, minCashBps: 10_000 };
    expect(propose(parse("be more careful"), { ...STATE, mandate: floor }).ok).toBe(false);
  });

  it("frequency: fewer trades halves the count and doubles the wait", () => {
    const p = ok(propose(parse("덜 자주 거래해"), STATE));
    expect(Object.fromEntries(p.changes.map((c) => [c.field, c.to]))).toEqual({ maxTradesPerDay: 5, cooldown: 1200 });
    expect(p.route.kind).toBe("sign");
  });

  it("a loss limit in USDT becomes the share of the vault, rounded down so it is never looser than asked", () => {
    const p = ok(propose(parse("stop after losing 10 today"), STATE));
    // 10 / 78 = 12.82…% → 1282 bps, looser than 5%, so queued
    expect(p.changes[0]).toMatchObject({ field: "dailyLossBps", to: 1282, looser: true });
    expect(p.notes[0]?.en).toContain("12.82%");
  });

  it("a loss of the whole vault or more is said plainly, with what the vault holds (found on testnet, Y7)", () => {
    const small = { ...STATE, nav: 88n * 10n ** 16n }; // 0.88 USDT, as the testnet vault holds
    for (const text of ["stop after losing 10 today", "오늘 10 잃으면 멈춰"]) {
      const p = propose(parse(text), small);
      expect(p.ok).toBe(false);
      if (p.ok) return;
      expect(p.reason.en).toBe(
        "10 USDT is at least everything the vault holds (0.88 USDT now), and a daily loss limit must be less than all of it. Say a smaller amount, or a percentage below 100%.",
      );
      expect(p.reason.ko).toContain("0.88 USDT");
    }
    for (const text of ["max daily loss 100%", "stop loss at 100%", "trailing stop 100%"]) {
      const p = propose(parse(text), STATE);
      expect(p.ok, text).toBe(false);
      if (!p.ok) expect(p.reason.en).toContain("which is not a limit");
    }
  });

  it("stopping an asset is sell-only at once; starting it again waits", () => {
    const stop = ok(propose(parse("stop trading whsk"), STATE));
    expect(stop.route).toEqual({ kind: "disablePool", pool: POOL });
    const stopped: VaultState = { ...STATE, assets: [{ ...STATE.assets[0]!, sellOnly: true }] };
    const start = ok(propose(parse("add WHSK"), stopped));
    expect(start.route).toMatchObject({ kind: "queuePool", pool: POOL, waitSeconds: 3600 });
  });

  it("explains instead of proposing: unknown asset, no change, bad precision, refusals, unknown text", () => {
    const reasons = [
      propose(parse("stop trading wbtc"), STATE),
      propose(parse("add the tesla token"), STATE),
      propose(parse("at most 10 a day"), STATE),
      propose(parse("max 0.0000000000000000001 a trade"), STATE),
      propose(parse("stop loss at 3.333%"), STATE),
      propose(parse("withdraw everything"), STATE),
      propose(parse("what am I holding"), STATE),
      propose(parse("pause"), { ...STATE, entriesPaused: true }),
    ];
    for (const r of reasons) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason.en.length).toBeGreaterThan(10);
        expect(r.reason.ko).toMatch(/[가-힣]/);
      }
    }
  });

  it("never proposes a mandate the vault would refuse", () => {
    expect(propose(parse("keep 120% in cash"), STATE).ok).toBe(false);
    for (const text of [
      "be more careful",
      "be more aggressive",
      "smaller trades",
      "bigger trades",
      "trade more often",
      "trade less often",
    ]) {
      const p = propose(parse(text), STATE);
      if (p.ok && (p.route.kind === "sign" || p.route.kind === "queue")) expect(invalid(p.route.mandate)).toBeNull();
    }
  });

  it("refuses a TWAP window outside the vault's bounds, 300 to 1,800 seconds (MandateRules.validate)", () => {
    expect(invalid({ ...MANDATE, twapWindow: 299 })).toBe("twapWindow");
    expect(invalid({ ...MANDATE, twapWindow: 300 })).toBeNull();
    expect(invalid({ ...MANDATE, twapWindow: 1_800 })).toBeNull();
    expect(invalid({ ...MANDATE, twapWindow: 1_801 })).toBe("twapWindow");
    expect(invalid({ ...MANDATE, twapWindow: 3_600 })).toBe("twapWindow");
  });

  it("agrees with the vault's rule on which way each field loosens (MandateRules.looserField)", () => {
    expect(looserField({ ...MANDATE, cooldown: 300 }, MANDATE)).toBe("cooldown");
    expect(looserField({ ...MANDATE, cooldown: 900 }, MANDATE)).toBeNull();
    expect(looserField({ ...MANDATE, stopLossBps: 0 }, MANDATE)).toBe("stopLossBps");
    expect(looserField({ ...MANDATE, trailingBps: 300 }, MANDATE)).toBeNull(); // turning an exit on is tighter
    expect(looserField({ ...MANDATE, closeOnHalt: false }, MANDATE)).toBe("closeOnHalt");
    expect(looserField({ ...MANDATE, twapWindow: 300 }, MANDATE)).toBe("twapWindow");
  });

  it("converts decimals exactly", () => {
    expect(toUnits("12.5", 6)).toBe(12_500_000n);
    expect(toUnits("0.000001", 6)).toBe(1n);
    expect(toUnits("0.0000001", 6)).toBeNull();
  });
});

describe("contract errors in plain words", () => {
  const ctx = { quoteDecimals: 18, quoteSymbol: "USDT" };

  it("has a sentence in both languages for every error in the three contracts", () => {
    for (const abi of [mandateVaultAbi, decisionBookAbi, referenceFeedAbi]) {
      for (const e of abi as readonly { type: string; name?: string }[]) {
        if (e.type !== "error") continue;
        expect(SENTENCES[e.name ?? ""], e.name).toBeDefined();
      }
    }
  });

  it("decodes revert data with its numbers", () => {
    const data = encodeErrorResult({ abi: mandateVaultAbi, errorName: "TradeTooLarge", args: [25n * E18, 20n * E18] });
    const s = explainRevert(data, ctx);
    expect(s.en).toBe(
      "The trade is 25.00 USDT, above the most the vault allows in one trade right now (20.00 USDT): your limit, scaled down while the agent's record is short or after recent losses.",
    );
    expect(s.ko).toContain("25.00 USDT");
    const paused = encodeErrorResult({
      abi: mandateVaultAbi,
      errorName: "EntriesArePaused",
      args: ["0x4f50455241544f523a20686f6c64000000000000000000000000000000000000"],
    });
    expect(explainRevert(paused, ctx).en).toBe("New entries are paused (OPERATOR: hold); exits still work.");
    expect(explainRevert("0xdeadbeef", ctx).en).toContain("did not name");
  });
});
