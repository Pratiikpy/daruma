// Z3: the storage words the attack scenarios write decode back to what the contracts read: a revealed decision's five
// words (`DecisionBook.Decision`), a fresh reference (`ReferenceFeed.Ref`), a pool's `slot0` with only its price
// moved, and the vault's own execution hash.
import { describe, expect, it } from "vitest";
import { encodeErrorResult, getAddress, keccak256, pad, toHex, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { explainRevert } from "../../src/lib/controls/errors";
import { sqrtRatioAtTick } from "../../src/lib/card";
import {
  decisionWords,
  executionHash,
  mapSlot,
  movedSlot0,
  pushInBlock,
  referenceWord,
  SCENARIOS,
  SLOT,
  type Target,
} from "../../src/lib/attacks";

const POOL = getAddress("0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab");
const field = (w: Hex, shift: bigint, bits: bigint): bigint => (BigInt(w) >> shift) & ((1n << bits) - 1n);
const int24 = (v: bigint): number => Number(v >= 1n << 23n ? v - (1n << 24n) : v);

describe("a revealed decision in the book's storage", () => {
  const words = decisionWords(7n, {
    executionHash: `0x${"ab".repeat(32)}`,
    commitBlock: 36_383_896n,
    committedAt: 1_795_900_000n,
    pool: POOL,
    above: false,
    levelTick: -43_570,
    probBps: 6_000,
    horizon: 600,
  });
  const base = BigInt(keccak256(pad(toHex(SLOT.bookDecisions), { size: 32 }))) + 7n * 5n;
  const at = (i: bigint) => words[pad(toHex(base + i), { size: 32 })] as Hex;

  it("sits at element 7 of the array at slot 5, five words each", () => {
    expect(Object.keys(words)).toHaveLength(5);
    expect(at(1n)).toBe(`0x${"ab".repeat(32)}`);
  });

  it("packs commit block, time and the revealed status as the compiler lays them out", () => {
    expect(field(at(2n), 0n, 64n)).toBe(36_383_896n);
    expect(field(at(2n), 64n, 64n)).toBe(1_795_900_000n);
    expect(field(at(2n), 128n, 8n)).toBe(2n); // Status.Revealed
    expect(field(at(2n), 136n, 8n)).toBe(0n); // not consumed
  });

  it("packs the note: pool, direction, a negative level, probability, horizon, trade", () => {
    const n = at(3n);
    expect(getAddress(toHex(field(n, 0n, 160n), { size: 20 }))).toBe(POOL);
    expect(field(n, 160n, 8n)).toBe(0n);
    expect(int24(field(n, 168n, 24n))).toBe(-43_570);
    expect(field(n, 192n, 16n)).toBe(6_000n);
    expect(field(n, 208n, 32n)).toBe(600n);
    expect(field(n, 240n, 8n)).toBe(1n);
  });
});

describe("the reference and the pool", () => {
  it("writes a reference word with its tick and time at the pool's mapping slot", () => {
    const w = referenceWord(POOL, -43_571, 1_795_900_002n);
    const v = w[mapSlot(POOL, SLOT.feedRefOf)] as Hex;
    expect(int24(field(v, 0n, 24n))).toBe(-43_571);
    expect(field(v, 24n, 64n)).toBe(1_795_900_002n);
  });

  it("moves slot0's price and tick and keeps the observation fields and the lock", () => {
    const s: Target["slot0"] = [sqrtRatioAtTick(-43_570), -43_570, 17, 240, 240, 0, true];
    const w = movedSlot0(s, 400);
    expect(field(w, 0n, 160n)).toBe(sqrtRatioAtTick(-43_170));
    expect(int24(field(w, 160n, 24n))).toBe(-43_170);
    expect(field(w, 184n, 16n)).toBe(17n);
    expect(field(w, 200n, 16n)).toBe(240n);
    expect(field(w, 216n, 16n)).toBe(240n);
    expect(field(w, 240n, 8n)).toBe(1n);
  });
});

describe("a price pushed inside this block, as a real swap leaves the pool", () => {
  it("writes the old tick up to the block's time in the next observation, then moves slot0 to that index", () => {
    const t = {
      slot0: [sqrtRatioAtTick(-43_149), -43_149, 149, 240, 240, 0, true],
      observation: [1_795_954_216, -1_336_768_591_302n, 5n << 128n, true],
      liquidity: 4_357_594_644_943_231_824_550n,
    } as unknown as Target;
    const words = pushInBlock(t, 400, 1_795_954_316n);
    const obs = words[pad(toHex(SLOT.poolObservations + 150n), { size: 32 })] as Hex;
    expect(field(obs, 0n, 32n)).toBe(1_795_954_316n);
    // tickCumulative = last + oldTick × 100 s, as a signed 56-bit value
    const cum = field(obs, 32n, 56n);
    expect(cum >= 1n << 55n ? cum - (1n << 56n) : cum).toBe(-1_336_768_591_302n + -43_149n * 100n);
    expect(field(obs, 248n, 8n)).toBe(1n);
    const slot0 = words[pad(toHex(0n), { size: 32 })] as Hex;
    expect(int24(field(slot0, 160n, 24n))).toBe(-42_749);
    expect(field(slot0, 184n, 16n)).toBe(150n);
  });

  it("wraps the index at the cardinality", () => {
    const t = {
      slot0: [sqrtRatioAtTick(0), 0, 239, 240, 240, 0, true],
      observation: [1, 0n, 0n, true],
      liquidity: 1n,
    } as unknown as Target;
    expect(Object.keys(pushInBlock(t, 1, 2n))).toContain(pad(toHex(SLOT.poolObservations), { size: 32 }));
  });
});

describe("the scenarios", () => {
  it("are ten attacks and one control, each refused by a named rule except the control", () => {
    expect(SCENARIOS).toHaveLength(11);
    expect(SCENARIOS.filter((s) => s.expect === null).map((s) => s.id)).toEqual(["control"]);
    expect(new Set(SCENARIOS.map((s) => s.expect)).size).toBe(11);
    for (const s of SCENARIOS) {
      expect(s.title.ko).toMatch(/[가-힣]/);
      expect(s.pretends.ko).toMatch(/[가-힣]/);
    }
  });

  it("commit to the trade the way the vault's executionHashOf does", () => {
    const t = { chainId: 133, vault: POOL, mandateVersion: 11n } as unknown as Target;
    const h = executionHash(t, {
      pool: POOL,
      buy: true,
      amountIn: 1n,
      minOut: 0n,
      deadline: 100n,
      decisionId: 0n,
    });
    expect(h).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("the vault's answer in words", () => {
  it("groups large amounts as every other figure is written", () => {
    const data = encodeErrorResult({
      abi: mandateVaultAbi,
      errorName: "TradeTooLarge",
      args: [50_000n * 10n ** 18n, 10n * 10n ** 18n],
    });
    expect(explainRevert(data, { quoteDecimals: 18, quoteSymbol: "USDT" }).en).toBe(
      "The trade is 50,000.00 USDT, above the most the vault allows in one trade right now (10.00 USDT): your limit, scaled down while the agent's record is short or after recent losses.",
    );
  });
});
