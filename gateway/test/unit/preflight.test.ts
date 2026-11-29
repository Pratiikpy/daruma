// PRD P7: what the simulated call would do to the vault's money, judged from its traced transfers.
import { describe, expect, it } from "vitest";
import { encodeAbiParameters, pad, type Address, type Hex } from "viem";
import {
  NATIVE,
  expectationFor,
  judgeSimulation,
  type SimCall,
  type SimLog,
  type VaultView,
} from "../../src/engine/preflight.js";

const VAULT = "0x58767CDFC12aA4B289f2cb330b35960058Db58fa" as Address;
const POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC" as Address;
const OTHER_POOL = "0x00000000000000000000000000000000000Ba11e" as Address;
const USDT = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029" as Address;
const WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1" as Address;
const THIEF = "0x000000000000000000000000000000000000bad1" as Address;
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;

const transfer = (token: Address, from: Address, to: Address, value: bigint): SimLog => ({
  address: token,
  topics: [TOPIC, pad(from), pad(to)],
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});
const call = (logs: SimLog[], status: Hex = "0x1"): SimCall => ({ status, gasUsed: "0x2710", returnData: "0x", logs });
const buy = {
  kind: "swap",
  pool: POOL,
  tokenIn: USDT,
  tokenOut: WHSK,
  maxIn: 20_000_000n,
  minOut: 240n * 10n ** 18n,
} as const;

describe("a swap's flows", () => {
  it("passes when the vault pays at most its input to the pool and gets at least the floor back from it", () => {
    const v = judgeSimulation(
      call([transfer(USDT, VAULT, POOL, 20_000_000n), transfer(WHSK, POOL, VAULT, 249n * 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(v).toMatchObject({ ok: true, sent: 20_000_000n, received: 249n * 10n ** 18n, gasUsed: 10_000n });
  });
  it("refuses an output below the floor", () => {
    const v = judgeSimulation(
      call([transfer(USDT, VAULT, POOL, 20_000_000n), transfer(WHSK, POOL, VAULT, 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toContain("below the floor");
  });
  it("refuses spending more than the trade's input", () => {
    const v = judgeSimulation(
      call([transfer(USDT, VAULT, POOL, 20_000_001n), transfer(WHSK, POOL, VAULT, 250n * 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(!v.ok && v.reason).toContain("more than 20000000");
  });
  it("refuses a route through another pool, a payment to a third address and a token the trade does not name", () => {
    const viaOther = judgeSimulation(
      call([transfer(USDT, VAULT, OTHER_POOL, 1n), transfer(WHSK, OTHER_POOL, VAULT, 250n * 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(!viaOther.ok && viaOther.reason).toContain("not the trade's input to its pool");
    const thief = judgeSimulation(
      call([
        transfer(USDT, VAULT, POOL, 1n),
        transfer(USDT, VAULT, THIEF, 1n),
        transfer(WHSK, POOL, VAULT, 250n * 10n ** 18n),
      ]),
      VAULT,
      buy,
    );
    expect(thief.ok).toBe(false);
    const wrongToken = judgeSimulation(
      call([transfer(WHSK, VAULT, POOL, 1n), transfer(WHSK, POOL, VAULT, 250n * 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(wrongToken.ok).toBe(false);
  });
  it("does not count the floor as met by tokens from somewhere other than the pool", () => {
    const v = judgeSimulation(
      call([transfer(USDT, VAULT, POOL, 20_000_000n), transfer(WHSK, OTHER_POOL, VAULT, 250n * 10n ** 18n)]),
      VAULT,
      buy,
    );
    expect(!v.ok && v.reason).toContain("receive 0");
  });
});

describe("every other call", () => {
  it("passes when nothing leaves the vault, and inflows alone are harmless", () => {
    expect(judgeSimulation(call([]), VAULT, { kind: "none" }).ok).toBe(true);
    expect(judgeSimulation(call([transfer(USDT, THIEF, VAULT, 5n)]), VAULT, { kind: "none" }).ok).toBe(true);
  });
  it("refuses any token or native HSK leaving the vault", () => {
    const token = judgeSimulation(call([transfer(USDT, VAULT, THIEF, 1n)]), VAULT, { kind: "none" });
    expect(!token.ok && token.reason).toContain("out of the vault");
    const native = judgeSimulation(call([transfer(NATIVE as Address, VAULT, THIEF, 1n)]), VAULT, { kind: "none" });
    expect(native.ok).toBe(false);
  });
  it("refuses a call that fails, naming what failed", () => {
    const v = judgeSimulation({ ...call([], "0x0"), error: { message: "execution reverted" } }, VAULT, {
      kind: "none",
    });
    expect(!v.ok && v.reason).toBe("the call fails in simulation: execution reverted");
  });
  it("ignores logs that are not ERC-20 transfers", () => {
    const nft: SimLog = { address: POOL, topics: [TOPIC, pad(VAULT), pad(THIEF), pad("0x01")], data: "0x" };
    expect(judgeSimulation(call([nft]), VAULT, { kind: "none" }).ok).toBe(true);
  });
});

describe("the expectation each call kind gets", () => {
  const view: VaultView = { quote: async () => USDT, assetOf: async () => WHSK, poolOf: async () => POOL };
  const trade = { pool: POOL, amountIn: 7n, minOut: 9n, deadline: 0n, decisionId: 1n };
  it("a buy spends the quote token for the asset; a sell the reverse", async () => {
    expect(await expectationFor({ kind: "swap", trade: { ...trade, buy: true } }, view)).toEqual({
      kind: "swap",
      pool: POOL,
      tokenIn: USDT,
      tokenOut: WHSK,
      maxIn: 7n,
      minOut: 9n,
    });
    expect(await expectationFor({ kind: "swap", trade: { ...trade, buy: false } }, view)).toMatchObject({
      tokenIn: WHSK,
      tokenOut: USDT,
    });
  });
  it("a stop sells at most its slice of the asset to the asset's pool", async () => {
    expect(await expectationFor({ kind: "stopOut", asset: WHSK, maxSliceIn: 3n }, view)).toEqual({
      kind: "swap",
      pool: POOL,
      tokenIn: WHSK,
      tokenOut: USDT,
      maxIn: 3n,
      minOut: 1n,
    });
  });
  it("everything else may move nothing out", async () => {
    for (const t of [{ kind: "heartbeat" }, { kind: "checkpoint" }, { kind: "settle", id: 1n }] as const) {
      expect(await expectationFor(t, view)).toEqual({ kind: "none" });
    }
  });
});
