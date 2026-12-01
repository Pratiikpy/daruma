// The owner's rules as the Limits screen lists them (HUMAN 14): the gateway's list joined with the vault's count, each
// one's state, and a rule signed before "Stop every rule" read as stopped.
import { describe, expect, it } from "vitest";
import { buildRule } from "../../src/lib/rules/build";
import { parseRule } from "../../src/lib/rules/parse";
import { ruleDigest } from "../../src/lib/rules/typed";
import type { RuleTerms } from "../../src/lib/rules/types";
import { ruleItems, signedEpoch, stateText } from "../../src/lib/rules/view";
import { ruleToWire } from "../../src/lib/rules/wire";
import { facts, NOW, VAULT } from "../support/rulesFacts";

const f = facts({ epoch: 1n });

function make(text: string, salt: bigint): RuleTerms {
  const r = parseRule(text);
  if (r.kind !== "draft") throw new Error(text);
  const b = buildRule(r.draft, f, salt);
  if (!b.ok) throw new Error(b.reason.en);
  return b.rule;
}
const target = (epoch: bigint) => ({ chainId: f.chainId, vault: VAULT, epoch });

interface Entry {
  rule: RuleTerms;
  epoch?: bigint;
  filled?: bigint;
  lastFill?: bigint;
  cancelled?: boolean;
  at?: number;
  text?: string;
}
const listed = (e: Entry) => ({
  ruleId: ruleDigest(e.rule, target(e.epoch ?? 1n)),
  rule: ruleToWire(e.rule),
  signature: "0x" + "11".repeat(65),
  text: e.text ?? "",
  at: e.at ?? 1,
  filled: (e.filled ?? 0n).toString(),
  lastFill: (e.lastFill ?? 0n).toString(),
  cancelled: e.cancelled ?? false,
  expired: false,
  remaining: "0",
});
const items = (...e: Entry[]) => ruleItems({ block: "5", rules: e.map(listed) }, f);

describe("the state of each rule", () => {
  const buy = make("buy 20 USDT of WHSK under 0.015", 1n);

  it("is active when nothing has been filled", () => {
    const [i] = items({ rule: buy, text: "buy 20 USDT of WHSK under 0.015" });
    expect(i).toMatchObject({
      state: "active",
      canCancel: true,
      progressPct: 0,
      side: "buy",
      text: "buy 20 USDT of WHSK under 0.015",
    });
    expect(i?.progress.en).toBe("0 of 20 USDT filled");
    expect(i?.words.en).toContain("Buy up to 20 USDT of WHSK");
  });

  it("is waiting until the interval after the last fill has passed", () => {
    const plan = make("buy 70 USDT of WHSK over 7 days", 2n);
    const [i] = items({ rule: plan, filled: 10_000_000n, lastFill: BigInt(NOW - 100) });
    expect(i).toMatchObject({ state: "waiting", canCancel: true, waitingUntil: NOW - 100 + 86_400, progressPct: 14 });
    expect(stateText(i as never).en).toBe("Waiting until 2027-01-16 07:58 UTC");
    const [later] = items({ rule: plan, filled: 10_000_000n, lastFill: BigInt(NOW - 86_401) });
    expect(later?.state).toBe("active");
  });

  it("is filled when the vault has counted the whole total", () => {
    const [i] = items({ rule: buy, filled: 20_000_000n, lastFill: BigInt(NOW - 5) });
    expect(i).toMatchObject({ state: "filled", canCancel: false, progressPct: 100 });
    expect(i?.progress.ko).toBe("20 USDT 중 20 체결");
  });

  it("is expired once its end date has passed", () => {
    const [i] = ruleItems({ rules: [listed({ rule: { ...buy, expiry: BigInt(NOW - 1) }, epoch: 1n })] }, f);
    expect(i).toMatchObject({ state: "expired", canCancel: false });
  });

  it("is cancelled when the vault says so, even if it was also stopped", () => {
    expect(items({ rule: buy, cancelled: true })[0]).toMatchObject({ state: "cancelled", canCancel: false });
    expect(items({ rule: buy, cancelled: true, epoch: 0n })[0]?.state).toBe("cancelled");
  });

  it("is stopped when it was signed before Stop every rule", () => {
    const [i] = items({ rule: buy, epoch: 0n });
    expect(i).toMatchObject({ state: "revoked", canCancel: false });
    expect(stateText(i as never).en).toContain("Stop every rule");
  });

  it("is stopped when no epoch the vault has had gives its id", () => {
    const [i] = ruleItems({ rules: [{ ...listed({ rule: buy }), ruleId: "0x" + "ee".repeat(32) }] }, f);
    expect(i?.state).toBe("revoked");
  });

  it("counts a sell in the asset", () => {
    const sell = make("sell 0.05 WHSK above 70", 3n);
    const [i] = items({ rule: sell, filled: 25_000_000_000_000_000n });
    expect(i?.progress.en).toBe("0.025 of 0.05 WHSK filled");
    expect(i?.progressPct).toBe(50);
  });
});

describe("the list", () => {
  it("is newest first and says each rule in both languages", () => {
    const a = make("buy 20 USDT of WHSK under 0.015", 1n);
    const b = make("sell 0.05 WHSK above 70", 2n);
    const out = items({ rule: a, at: 10 }, { rule: b, at: 20 });
    expect(out.map((i) => i.side)).toEqual(["sell", "buy"]);
    expect(out[0]?.words.ko).toContain("WHSK 매도: 최대 0.05 WHSK");
    expect(out[1]?.title).toEqual({ en: "Buy WHSK", ko: "WHSK 매수" });
  });

  it("is empty for no rules, and an error for a list that does not read", () => {
    expect(ruleItems({ rules: [] }, f)).toEqual([]);
    expect(() => ruleItems({}, f)).toThrow();
    expect(() => ruleItems({ rules: [{ ruleId: "nope" }] }, f)).toThrow();
    expect(() =>
      ruleItems({ rules: [{ ...listed({ rule: make("buy 20 USDT of WHSK under 0.015", 1n) }), filled: 5 }] }, f),
    ).toThrow();
  });

  it("names a rule on a pool the vault does not list, and still lets it be cancelled", () => {
    const stray = {
      ...make("buy 20 USDT of WHSK under 0.015", 1n),
      pool: "0x9999999999999999999999999999999999999999" as const,
    };
    const [i] = items({ rule: stray });
    expect(i?.words.en).toContain("which this vault does not list");
    expect(i?.canCancel).toBe(true);
  });
});

describe("which epoch a rule was signed under", () => {
  const r = make("buy 20 USDT of WHSK under 0.015", 9n);
  it("finds it among the epochs the vault has had", () => {
    for (const e of [0n, 1n, 4n]) {
      expect(signedEpoch(r, ruleDigest(r, target(e)), { chainId: f.chainId, vault: VAULT, epoch: 4n })).toBe(e);
    }
    expect(signedEpoch(r, ruleDigest(r, target(5n)), { chainId: f.chainId, vault: VAULT, epoch: 4n })).toBeNull();
  });
});
