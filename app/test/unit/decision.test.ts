// Z4: one decision in full, joined from a real record the spine wrote on a fork of testnet (decision 0: committed in
// block 36,342,126, revealed in 36,342,127, swapped in 36,342,128, settled) against the chain's own transaction hashes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "@daruma/verify";
import { assemble } from "../../src/lib/decision";
import type { Entry } from "../../src/lib/answer/record";

const ENTRIES = parse(
  readFileSync(join(__dirname, "..", "fixture", "decision", "2026-11-29.jsonl"), "utf8"),
) as unknown as Entry[];
const CHAIN = {
  commit: "0x666c1a3581ee26ed657b58a831f12fd25ccc97ae4333155d059d03eb4c84d140",
  reveal: "0x103dba09e0bef7e873735edb7d0f587de13e4cdac24c6401dcccea85f0b55999",
  swap: "0xc72808fa967e6a61a1cb53f9aae2fbbb980514d301fab76a20dfce6716b4afd0",
  settle: "0xe3504e8fb54e3f8bf29fc57ffceab987897392befb0a144e1fb1e2c456821fe1",
};

describe("one decision from the record", () => {
  const d = assemble(0, ENTRIES, CHAIN);

  it("finds the decision, its text and its commitment", () => {
    expect(d).not.toBeNull();
    expect(d?.entry).toBe(5);
    expect(d?.text).toBe("Spine test on testnet: a small buy to prove the path end to end. Not a forecast.");
    expect(d?.commitHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("joins the ruling it was committed on and the later one its swap was approved on, each with its snapshot", () => {
    expect(d?.committed?.entry).toBe(3);
    expect(d?.committed?.snapshot?.entry).toBe(2);
    expect(d?.traded?.entry).toBe(8);
    expect(d?.traded?.snapshot?.entry).toBe(7);
    expect(d?.traded?.verdicts).toHaveLength(13);
    expect(d?.traded?.refused).toBe(false);
    expect(d?.traded?.snapshot?.simulation).toEqual({ passed: true, stage: "VAULT", minOut: 38178445903353587n });
    expect(d?.traded?.snapshot?.spotTick).toBe(-43537);
    expect(d?.traded?.snapshot?.twapTick).toBe(-43577);
    expect(d?.traded?.snapshot?.refTick).toBe(-43578);
  });

  it("takes the trade's terms from the swap's approval and the fill by the chain's swap hash, checked three ways", () => {
    expect(d?.trade).toEqual({
      amountIn: 3_000_000_000_000_000_000n,
      minOut: 38_178_445_903_353_587n,
      deadline: 1_795_878_214,
      buy: true,
      pool: "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab",
    });
    expect(d?.fill).toEqual({
      entry: 39,
      tx: CHAIN.swap,
      amountIn: 3_000_000_000_000_000_000n,
      amountOut: 38_564_086_771_064_230n,
      agrees: true,
    });
    // the fill is not below the floor the vault's simulation set
    expect((d?.fill?.amountOut ?? 0n) >= (d?.trade?.minOut ?? 0n)).toBe(true);
  });

  it("names every transaction sent by the chain's hashes, with its block and gas", () => {
    const by = Object.fromEntries((d?.sent ?? []).map((s) => [s.label, s]));
    expect(by.commit?.block).toBe(36_342_126n);
    expect(by.reveal?.block).toBe(36_342_127n);
    expect(by.swap?.block).toBe(36_342_128n);
    expect(by.swap?.paidWei).toBe(34_148_415n);
    expect(d?.settlement?.tx).toBe(CHAIN.settle);
  });

  it("does not lend this decision a fill the chain does not tie to it, and says nothing of a decision it lacks", () => {
    const other = assemble(0, ENTRIES, { ...CHAIN, swap: `0x${"00".repeat(32)}` });
    expect(other?.fill).toBeNull();
    expect(assemble(7, ENTRIES, CHAIN)).toBeNull();
  });
});

// E3a and B8: the real record of HSK Chain testnet, 2026-12-01, decision 1 (commit 36,461,551, reveal 36,461,560, swap
// 36,461,590, settle 36,461,879), with its fill marked from the chain's history as entry 142.
describe("a decision on testnet, with its fill marked", () => {
  const entries = parse(
    readFileSync(join(__dirname, "..", "fixture", "decision-testnet", "2026-12-01.jsonl"), "utf8"),
  ) as unknown as Entry[];
  const chain = {
    commit: "0x3e32e21f4a1e070965bf689d7b43971d818e49f76eebfcb3fd6405da7ceac5d8",
    reveal: "0x554e5661b0b72490b2271b7ac4af4651d323ef69219a3bab00a411934c26e613",
    swap: "0x511cf0ed48b20589dfb8ff8a5663b5198f04f7f6da7695698ea07b9544dc960d",
    settle: "0x516626391e731379ff8f934c14983494535735acb841876e9ee1241eaf5113f2",
  };
  const d = assemble(1, entries, chain);

  it("joins the markouts of its own fill, every offset and the horizon, with what they were marked against", () => {
    expect(d?.fill?.entry).toBe(141);
    expect(d?.markouts?.entry).toBe(142);
    expect(d?.markouts?.reference).toBe("testnet: the pool's own hour average, not a world price");
    expect(d?.markouts?.marks.map((m) => [m.at, m.afterS, m.bps])).toEqual([
      ["1s", 1, "-4.33"],
      ["5s", 5, "-4.33"],
      ["30s", 30, "-4.33"],
      ["300s", 300, "-4.33"],
      ["horizon", 522, "-4.33"],
    ]);
    expect(d?.entries).toContain(142);
  });

  it("lends no markouts to a decision whose fill the chain does not tie to it", () => {
    expect(assemble(1, entries, { ...chain, swap: null })?.markouts).toBeNull();
  });
});
