// The owner's exit floor (F7, M2): the vault's own pricing, ported and checked against the contract's vectors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sqrtRatioAtTick } from "../../src/lib/card";
import { convert, exitFloor, exitMinOut, meanTickFromCumulatives } from "../../src/lib/exits/floor";
import { fullStopCalls } from "../../src/lib/exits/fullStop";

const v = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "contracts", "test", "vectors", "pricing.json"), "utf8"),
) as Record<string, Record<string, (string | number | boolean)[]>>;

describe("the vault's pricing, ported", () => {
  it("converts exactly as VaultPricing.convert does, on every vector", () => {
    const c = v.convert!;
    const keys = Object.keys(c);
    const n = (c[keys[0]!] ?? []).length;
    expect(n).toBeGreaterThan(0);
    for (let i = 0; i < n; i += 1) {
      const amount = BigInt(String(c.amount![i]));
      // the vectors give the tick; the contract converts at that tick's square-root price
      const sqrtP = sqrtRatioAtTick(Number(c.tick![i]));
      const fromToken0 = Boolean(c.fromToken0![i]);
      expect(convert(amount, sqrtP, fromToken0)).toBe(BigInt(String(c.out![i])));
    }
  });

  it("gives VaultPricing.exitFloor's floor on every vector", () => {
    const e = v.exitFloor!;
    for (let i = 0; i < e.out!.length; i += 1) {
      const got = exitFloor(
        Boolean(e.assetIsToken0![i]),
        Number(e.fee![i]),
        Number(e.anchorTick![i]),
        BigInt(String(e.sold![i])),
        Number(e.exitSlipBps![i]),
      );
      expect(got).toBe(BigInt(String(e.out![i])));
    }
  });
});

describe("what an exit asks for", () => {
  it("is the fresh quote less the slippage, never below the TWAP floor", () => {
    expect(exitMinOut(1_000_000n, 900_000n, 100)).toBe(990_000n);
    // a pool pushed down while the quote is read: the floor holds
    expect(exitMinOut(500_000n, 900_000n, 100)).toBe(900_000n);
    expect(exitMinOut(null, 900_000n, 100)).toBe(900_000n);
  });

  it("rounds the TWAP's mean tick toward negative infinity, as the vault does", () => {
    expect(meanTickFromCumulatives(0n, 600n, 60)).toBe(10);
    expect(meanTickFromCumulatives(0n, -601n, 60)).toBe(-11);
    expect(meanTickFromCumulatives(0n, -600n, 60)).toBe(-10);
  });
});

describe("a full stop's order (F7, M1)", () => {
  const v = "0x0000000000000000000000000000000000000001" as const;
  const pause = { to: v, data: "0x01" as const };
  const revoke = { to: v, data: "0x02" as const };
  const exit = { to: v, data: "0x03" as const };

  it("halts and revokes before any exit, so a failed exit never leaves the agent's key live", () => {
    expect(fullStopCalls({ paused: false, revoke: true }, { pause, revoke }, [exit, exit])).toEqual([
      pause,
      revoke,
      exit,
      exit,
    ]);
  });

  it("skips a halt the chain already has, and the revoke when it was not asked for", () => {
    expect(fullStopCalls({ paused: true, revoke: true }, { pause, revoke }, [exit])).toEqual([revoke, exit]);
    expect(fullStopCalls({ paused: false, revoke: false }, { pause, revoke }, [])).toEqual([pause]);
  });
});
