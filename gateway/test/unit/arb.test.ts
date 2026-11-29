// AR4: an arbitrage intent is built to the vault's ArbExecutor, parsed from a request, and checked against its approved
// terms before signing: any changed argument, a zero size or floor, or a key that may not arbitrage is refused.
import { describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { arbExecutorAbi } from "@daruma/abi";
import {
  AGENT_KINDS,
  buildCall,
  KEEPER_KINDS,
  TermsMismatchError,
  verifyBeforeSigning,
  type Terms,
  type Wiring,
} from "../../src/engine/calls.js";
import { termsFromRequest } from "../../src/http/intents.js";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const W: Wiring = { chainId: 177, agent: A(1), vault: A(2), book: A(3), arb: A(4) };
const ARB: Terms = {
  kind: "arb",
  arb: {
    asset: A(10),
    buy: { kind: 1, pool: A(11) },
    buyFactory: A(12),
    sell: { kind: 0, pool: A(13) },
    sellFactory: A(0),
    amountIn: 300_000n,
    minProfit: 1_234n,
    deadline: 1_900_000_000n,
  },
};

function req(t: Terms, data?: Hex) {
  const c = buildCall(W, t);
  return {
    chainId: 177,
    from: W.agent,
    to: c.to,
    data: data ?? c.data,
    value: 0n,
    gas: 600_000n,
    maxFeePerGas: 10n ** 9n,
    maxPriorityFeePerGas: 1n,
  };
}

describe("an arbitrage intent", () => {
  it("is a call to the vault's executor with the approved arguments, in order", () => {
    const c = buildCall(W, ARB);
    expect(c.to).toBe(W.arb);
    const d = decodeFunctionData({ abi: arbExecutorAbi, data: c.data });
    expect(d.functionName).toBe("arb");
    expect(d.args).toEqual([
      A(10),
      { kind: 1, pool: A(11) },
      A(12),
      { kind: 0, pool: A(13) },
      A(0),
      300_000n,
      1_234n,
      1_900_000_000n,
    ]);
  });

  it("is refused by an engine with no executor", () => {
    expect(() => buildCall({ ...W, arb: undefined }, ARB)).toThrow("no arbitrage executor");
  });

  it("passes the check before signing exactly as approved, and nothing else does", () => {
    expect(() => verifyBeforeSigning(W, ARB, req(ARB), 10n ** 18n)).not.toThrow();
    // the same call with a lower floor, signed in place of the approved one
    const lower: Terms = { kind: "arb", arb: { ...ARB.arb, minProfit: 1n } };
    expect(() => verifyBeforeSigning(W, ARB, req(ARB, buildCall(W, lower).data), 10n ** 18n)).toThrow(
      TermsMismatchError,
    );
    for (const zero of [{ minProfit: 0n }, { amountIn: 0n }]) {
      const t: Terms = { kind: "arb", arb: { ...ARB.arb, ...zero } };
      expect(() => verifyBeforeSigning(W, t, req(t), 10n ** 18n)).toThrow("a size and a floor above zero");
    }
  });

  it("is the agent's to make, never the keeper's", () => {
    expect(AGENT_KINDS.has("arb")).toBe(true);
    expect(KEEPER_KINDS.has("arb")).toBe(false);
  });

  it("is read from a request with every address checksummed and every amount exact", () => {
    const t = termsFromRequest({
      kind: "arb",
      arb: {
        asset: A(10).toLowerCase(),
        buy: { kind: 1, pool: A(11).toLowerCase() },
        buyFactory: A(12).toLowerCase(),
        sell: { kind: 0, pool: A(13).toLowerCase() },
        sellFactory: A(0),
        amountIn: "300000",
        minProfit: "1234",
        deadline: "1900000000",
      },
    } as Parameters<typeof termsFromRequest>[0]);
    expect(t).toEqual(ARB);
  });
});
