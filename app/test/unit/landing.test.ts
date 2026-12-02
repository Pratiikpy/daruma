// E6: the landing page's facts and words. The price watch's widest gap against its cost, said first; the limits in the
// limits form's own sentences with their values; the signature line with the vault's delay; the questions route to an
// answer; every contract of the testnet deployment with its verified source.
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { route } from "../../src/lib/answer/ask";
import type { Mandate } from "../../src/lib/controls/mandate";
import {
  ASK,
  CAN,
  CANNOT,
  KEY_RULES,
  ruleLine,
  signatureLine,
  STEPS,
  watch,
  watchLabel,
  watchLine,
} from "../../src/lib/landing";
import { deployedContracts } from "../../src/server/landing";

const E18 = 10n ** 18n;
const MANDATE: Mandate = {
  version: 11n,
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
const CTX = { quoteDecimals: 18, quoteSymbol: "USDT", maxTwapWindow: 480, now: 1_790_000_000 };

const row = (world: string, premium: string, cost: string, action = "stand down") => ({
  world,
  premium_bps: premium,
  round_trip_bps: cost,
  action,
});
const AT = Date.UTC(2026, 10, 29, 6, 5);
const view = (rows: unknown[]) => ({ atMs: AT, block: 30_799_671, chainId: 177, rows });

describe("the price watch, said first", () => {
  it("names the widest gap and its cost when nothing pays, with its time and block", () => {
    const w = watch(view([row("HSK", "-41.6", "85.2"), row("ETH", "70.4", "94.1")]), null, AT + 60_000, 180_000);
    expect(w).toMatchObject({ kind: "gap", pair: "WETH / USDT", gapBps: 70, costBps: 94, pays: false, stale: false });
    expect(watchLine(w, "en")).toBe(
      "Daruma passes on trades that do not pay for themselves. At its last look at HSKSwap on mainnet (06:05 UTC, mainnet block 30,799,671), the widest gap against the world was WETH / USDT at 70 bp, and a round trip costs 94 bp, so it did not trade.",
    );
    expect(watchLine(w, "ko")).toContain("WETH / USDT 70bp");
    expect(watchLine(w, "ko")).toContain("왕복 비용이 94bp");
  });

  it("gives the date when the view is old, and never calls an old view current", () => {
    const w = watch(view([row("HSK", "12", "85")]), null, AT + 86_400_000, 180_000);
    expect(w.kind === "gap" && w.stale).toBe(true);
    expect(watchLine(w, "en")).toContain("(2026-11-29 06:05 UTC, mainnet block 30,799,671)");
  });

  it("says a pool worth watching is still up to the gates", () => {
    const w = watch(view([row("HSK", "130", "85", "watch")]), null, AT, 180_000);
    expect(watchLine(w, "en")).toContain("The kernel's gates still decide whether it trades.");
  });

  it("labels the line by what it says: passed on, worth watching, or the watch itself", () => {
    expect(watchLabel(watch(view([row("HSK", "12", "85")]), null, AT, 180_000)).en).toBe("What it passes on");
    expect(watchLabel(watch(view([row("HSK", "130", "85", "watch")]), null, AT, 180_000)).en).toBe("Worth watching");
    expect(watchLabel(watch(null, null, AT, 180_000)).en).toBe("Price watch");
  });

  it("says plainly when the watch is not running, in both languages", () => {
    const w = watch(null, "no spread view: the recorder has not written one", AT, 180_000);
    expect(w.kind).toBe("none");
    expect(watchLine(w, "en")).toBe("The price watch is not running here, so there is no gap to show right now.");
    expect(watchLine(w, "ko")).toMatch(/[가-힣]/);
  });
});

describe("the limits, the key and the signature", () => {
  it("says each key limit in the limits form's words with its value", () => {
    expect(KEY_RULES.map((f) => ruleLine(f, MANDATE, CTX, "en"))).toEqual([
      "Never put more than 20 USDT in one trade",
      "Trade at most 10 times a day",
      "Stop for the day after losing 2.5%",
      "Close a position if it falls 3% from my cost",
      "Never put more than 60% of the vault into one asset",
      "Always keep at least 30% of the vault in cash",
    ]);
    for (const f of KEY_RULES) expect(ruleLine(f, MANDATE, CTX, "ko")).toMatch(/[가-힣]/);
  });

  it("says a stop loss switched off as off, not as zero", () => {
    expect(ruleLine("stopLossBps", { ...MANDATE, stopLossBps: 0 }, CTX, "en")).toBe(
      "No stop loss is set: a falling position is not closed by this rule.",
    );
  });

  it("names the vault's own delay for a looser limit", () => {
    expect(signatureLine(3600, "en")).toContain("A looser one waits 1 hour in the vault");
    expect(signatureLine(86_400 * 2, "ko")).toContain("2일");
  });

  it("has every line in both languages", () => {
    for (const b of [...CAN, ...CANNOT, ...ASK, ...STEPS.flatMap((s) => [s.title, s.body])]) {
      expect(b.en.length).toBeGreaterThan(0);
      expect(b.ko).toMatch(/[가-힣]/);
    }
  });

  it("offers only questions the chat answers, in both languages", () => {
    for (const q of ASK) {
      expect(route(q.en), q.en).not.toMatch(/^(unknown|setting)$/);
      expect(route(q.ko), q.ko).not.toMatch(/^(unknown|setting)$/);
    }
  });
});

describe("the contracts, from the deployment record", () => {
  // vault v2 (2026-12-01): its manifest is deployments/133.json
  const VAULT = getAddress("0xfac2ca70df72bfa6a1bf8745d606f59f93e1caeb");

  it("lists the testnet vault's three contracts and five libraries, each with where its source is verified", () => {
    const c = deployedContracts(133, VAULT);
    expect(c.map((x) => x.name).sort()).toEqual([
      "DecisionBook",
      "MandateRules",
      "MandateVault",
      "ReferenceFeed",
      "TradeGates",
      "VaultAdmin",
      "VaultLedger",
      "VaultPricing",
    ]);
    expect(
      c
        .filter((x) => x.library)
        .map((x) => x.name)
        .sort(),
    ).toEqual(["MandateRules", "TradeGates", "VaultAdmin", "VaultLedger", "VaultPricing"]);
    expect(c).toHaveLength(8);
    // where each source is verified, as the deployment records it: the book and the feed on the explorer; the vault
    // and its libraries not yet (F7c: the explorer refuses their 300 KB upload), so the page claims no source for them
    for (const x of c) expect(x.source === null, x.name).toBe(!["DecisionBook", "ReferenceFeed"].includes(x.name));
    for (const n of ["DecisionBook", "ReferenceFeed"])
      expect(c.find((x) => x.name === n)?.source, n).toMatch(/^https:\/\//);
    expect(c.find((x) => x.name === "MandateVault")?.address).toBe(VAULT);
  });

  it("lists nothing for a vault the record did not deploy", () => {
    expect(deployedContracts(133, getAddress("0x0000000000000000000000000000000000000001"))).toEqual([]);
  });
});
