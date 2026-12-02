// F10, the app's half (with the gateway's own test and the core's): no price shown or used here is chosen by falling
// back to the pool's spot price, and a figure that cannot be valued is null and says so, never zero.
// The registry below lists every gateway and app module that reads a pool's spot price with its verdict, so a new one
// cannot be added without someone deciding that it can never stand in for a missing TWAP or world price.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cycleCost, summarise, type PaidTx } from "../../src/lib/gasCost";
import { exitMinOut } from "../../src/lib/exits/floor";
import { performance, type Flow, type Sample } from "../../src/lib/desk/performance";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const PRICE_PATHS: Readonly<Record<string, string>> = {
  "gateway/src/chain/abis.ts": "ABI text: names slot0 and nothing else",
  "gateway/src/quote/direct.ts":
    "the quoter's own simulation; the pool's mid is only the base the impact is measured from",
  "gateway/src/quote/maths.ts": "converts an amount at a given price; chooses none",
  "gateway/src/reads/pools.ts": "reads slot0 as the pool's state, labelled as such",
  "app/src/app/proof/decision/[id]/page.tsx": "shows the recorded sqrtPriceX96 of a past ruling, as recorded",
  "app/src/client/exitAtClick.ts":
    "a spot quote can only raise the floor, never set it below the TWAP's (tested below)",
  "app/src/lib/attacks.ts": "text of the spot-push attacks the kernel refuses",
  "app/src/lib/card.ts": "the pool's tick as 'the pool', beside the vault's value at its TWAP (null when unavailable)",
  "app/src/lib/decision.ts": "parses a recorded ruling; a missing TWAP or gas value stays null",
  "app/src/lib/desk/impact.ts": "impact is the move from the pool's price before to after a quoted swap",
  "app/src/lib/exits/floor.ts": "the exit floor is the TWAP's; a spot quote only raises it",
  "app/src/lib/gasCost.ts": "gas valued at the WHSK pool's price at the decision's block; null when it cannot be read",
  "app/src/lib/limits/presets.ts": "sizes presets from the pool's depth at its current price; no price is chosen",
  "app/src/server/desk.ts": "values owner deposits at the pool's price at that block; unlisted token is null, not zero",
  "app/src/server/gasCost.ts": "reads the WHSK pool at the decision's block; no WHSK pool gives null",
  "app/src/server/history.ts":
    "the chart's pool line is the pool's price; the world line is null when the reference is stale",
  "app/src/server/limits.ts": "impact from a quoter simulation; a failed quote is null",
  "app/src/lib/rules/parse.ts": "the word 'spot' in a list of words the rule parser ignores; it reads no price",
  "app/src/server/rules.ts":
    "reads each listed pool's tick only to show the pool's price on a rule card and to set the default margin the owner sees and signs; the vault checks every fill against its own TWAP gates",
  "app/src/lib/rules/cost.ts":
    "converts gas at a WHSK pool price it is given; every fill is judged against the reference feed's tick, never a pool's spot",
  "app/src/server/ruleCost.ts":
    "values a rule fill's gas at the WHSK pool's price in the fill's block, rounded up as a cost; no WHSK pool is an error, never zero gas",
  "app/src/server/read.ts": "the card's pool price is labelled the pool's; the TWAP value is null when unavailable",
};
const SPOT_READ = /slot0|sqrtPriceX96|spotTick|\bspot\b/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" || name === ".next" ? [] : files(p);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts") ? [p] : [];
  });
}

const sources = ["gateway/src", "app/src"].flatMap((d) => files(join(ROOT, d)));
const rel = (p: string): string => relative(ROOT, p).split(sep).join("/");

describe("every module that reads a pool's spot price has a recorded verdict", () => {
  it("has no unregistered reader and no stale entry", () => {
    const found = sources.filter((p) => SPOT_READ.test(readFileSync(p, "utf8"))).map(rel);
    const unregistered = found.filter((f) => !(f in PRICE_PATHS));
    expect(
      unregistered,
      "decide whether it can stand in for a missing TWAP or reference, test that it cannot, register it",
    ).toEqual([]);
    expect(Object.keys(PRICE_PATHS).filter((f) => !found.includes(f))).toEqual([]);
  });

  it("takes spot nowhere where the TWAP or the world price is missing", () => {
    const swap =
      /twap\w*\s*(\?\?|\|\|)\s*[\w.]*spot|[\w.]*spot\w*\s*(\?\?|\|\|)\s*[\w.]*twap|twap\w*\s*===\s*null\s*\?\s*[\w.]*spot|twap\w*\s*!==\s*null\s*\?[^:]*:\s*[\w.]*spot/i;
    expect("const t = pool.twap ?? pool.spotTick").toMatch(swap);
    expect("const t = twapTick === null ? spotTick : twapTick").toMatch(swap);
    expect("const t = twapTick !== null ? twapTick : spotTick").toMatch(swap);
    expect("const dev = spotTick - twapTick").not.toMatch(swap);
    const hits = sources.flatMap((p) =>
      readFileSync(p, "utf8")
        .split(/\r?\n/)
        .flatMap((line, i) => (swap.test(line) ? [`${rel(p)}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(hits).toEqual([]);
  });
});

const paid = new Map<string, PaidTx>([["0xa", { gasUsed: 100_000n, feeWei: 10n ** 14n }]]);

describe("gas that cannot be priced is null, never zero or spot", () => {
  it("has no fee in the quote token and no share without HSK's price", () => {
    const c = cycleCost(1, ["0xa"], paid, 20_000_000n, null);
    expect(c.feeQuote).toBeNull();
    expect(c.shareBps).toBeNull();
    expect(c.shareUnderOneBps).toBe(false);
    expect(summarise([c]).worstShareBps).toBeNull();
  });
});

describe("an owner's exit is never priced below the TWAP by a pushed spot", () => {
  it("falls back to the TWAP floor when no quote can be had", () => {
    expect(exitMinOut(null, 900n, 100)).toBe(900n);
  });
  it("ignores a spot quote pushed under the TWAP floor and takes one above it", () => {
    expect(exitMinOut(500n, 900n, 100)).toBe(900n);
    expect(exitMinOut(2_000n, 900n, 100)).toBe(1_980n);
  });
});

const s = (block: number, value: number | null): Sample => ({
  block: BigInt(block),
  time: 1_800_000_000 + block,
  value: value === null ? null : BigInt(value),
});

describe("the desk's return is not computed on a deposit it could not value", () => {
  const samples = [s(1, 100), s(2, 110), s(3, 210), s(4, 231)];
  const valued: Flow[] = [
    { block: 1n, amount: 100n },
    { block: 3n, amount: 100n },
  ];

  it("shows the figures when every flow is valued", () => {
    const p = performance(samples, valued);
    expect(p).toMatchObject({ returnBps: 2_100, unvaluedFlows: 0, netIn: 200n });
  });

  it("shows none, and counts what it could not value, when a flow is unknown (not zero)", () => {
    const p = performance(samples, [valued[0] as Flow, { block: 3n, amount: null }]);
    expect(p.returnBps).toBeNull();
    expect(p.maxDrawdownBps).toBeNull();
    expect(p.troughTime).toBeNull();
    expect(p.unvaluedFlows).toBe(1);
    expect(p.netIn).toBe(100n);
  });
});
