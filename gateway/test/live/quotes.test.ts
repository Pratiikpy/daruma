// W3: a quote equals QuoterV2's own `eth_call` answer for the same input at the same block, both directions and both
// trade types; HSKSwap's router, asked the same question, agrees to the last unit on the pool it chose.
import { describe, expect, it } from "vitest";
import { quoterV2Abi } from "../../src/chain/abis.js";
import { createChainClient } from "../../src/chain/client.js";
import { MAINNET, TESTNET, type NetworkConfig } from "../../src/config/networks.js";
import { quote, QuoteError, type QuoteDeps } from "../../src/quote/service.js";
import { createSor } from "../../src/quote/sor.js";
import { rawCall } from "./helpers.js";

function depsFor(net: NetworkConfig, withSor: boolean): QuoteDeps {
  const client = createChainClient(net);
  const decimals = new Map(Object.values(net.tokens).map((t) => [t.address.toLowerCase(), t.decimals]));
  return {
    client,
    pools: () => net.pools.map((p) => p.address),
    decimals: async (token) => {
      const d = decimals.get(token.toLowerCase());
      if (d === undefined) throw new Error(`no decimals for ${token}`);
      return d;
    },
    sor: withSor ? createSor(net) : null,
    blockTimeMs: () => 2000,
  };
}

describe.each([MAINNET, TESTNET] as NetworkConfig[])("quotes on $name", (net) => {
  const deps = depsFor(net, true);
  const usdt = net.tokens.USDT;
  const whsk = net.tokens.WHSK;
  if (!usdt || !whsk) throw new Error("WHSK and USDT are configured on every network");
  const tenUsd = 10n * 10n ** BigInt(usdt.decimals);
  const someWhsk = 50n * 10n ** 18n;

  it.each([
    ["USDT in, exact input", usdt.address, whsk.address, "EXACT_INPUT", tenUsd],
    ["WHSK in, exact input", whsk.address, usdt.address, "EXACT_INPUT", someWhsk],
    ["USDT out, exact output", whsk.address, usdt.address, "EXACT_OUTPUT", tenUsd],
    ["WHSK out, exact output", usdt.address, whsk.address, "EXACT_OUTPUT", someWhsk],
  ] as const)("%s equals QuoterV2 at the same block", async (_label, tokenIn, tokenOut, tradeType, amount) => {
    let q;
    try {
      q = await quote(
        { ...deps, sor: null },
        { tokenIn, tokenOut, tradeType, amount, maxHops: 1, slippageBps: 50, mode: "direct" },
      );
    } catch (error) {
      // a refusal is right only when the chain's own quoter cannot fill it either on any configured pool: a testnet
      // pool's range can run dry as people trade it (on 2026-12-01 the 0.05% pool filled 1 USDT out, not 5)
      expect(error).toBeInstanceOf(QuoteError);
      expect((error as QuoteError).code).toBe("NO_ROUTE_FOUND");
      const head = (await deps.client.head()).number;
      for (const pool of net.pools) {
        const args =
          tradeType === "EXACT_INPUT"
            ? {
                fn: "quoteExactInputSingle" as const,
                p: { tokenIn, tokenOut, amountIn: amount, fee: pool.fee, sqrtPriceLimitX96: 0n },
              }
            : {
                fn: "quoteExactOutputSingle" as const,
                p: { tokenIn, tokenOut, amount, fee: pool.fee, sqrtPriceLimitX96: 0n },
              };
        await expect(
          rawCall(net.rpcUrl, head, net.contracts.quoterV2, quoterV2Abi, args.fn, [args.p]),
        ).rejects.toThrow();
      }
      return;
    }
    const hop = q.best.route.pools[0];
    if (!hop) throw new Error("no hop");
    const direct =
      tradeType === "EXACT_INPUT"
        ? ((await rawCall(net.rpcUrl, q.block.number, net.contracts.quoterV2, quoterV2Abi, "quoteExactInputSingle", [
            { tokenIn, tokenOut, amountIn: amount, fee: hop.fee, sqrtPriceLimitX96: 0n },
          ])) as readonly bigint[])
        : ((await rawCall(net.rpcUrl, q.block.number, net.contracts.quoterV2, quoterV2Abi, "quoteExactOutputSingle", [
            { tokenIn, tokenOut, amount, fee: hop.fee, sqrtPriceLimitX96: 0n },
          ])) as readonly bigint[]);
    if (tradeType === "EXACT_INPUT") {
      expect(q.best.amountOut).toBe(direct[0]);
      expect(q.limit).toBe((q.best.amountOut * 9950n) / 10_000n);
    } else {
      expect(q.best.amountIn).toBe(direct[0]);
      expect(q.limit).toBe((q.best.amountIn * 10_050n + 9_999n) / 10_000n);
    }
    // the fee alone is 0.30% or 0.05%: the impact, fee included, is at least the fee
    expect(Number(q.impactBps)).toBeGreaterThanOrEqual(Math.floor(q.feeBps));
    expect(q.expiresAtBlock).toBe(q.block.number + 6n);
  });

  it("HSKSwap's router agrees with QuoterV2 to the last unit on the pool it chose", async () => {
    const q = await quote(deps, {
      tokenIn: usdt.address,
      tokenOut: whsk.address,
      tradeType: "EXACT_INPUT",
      amount: tenUsd,
      maxHops: 1,
      slippageBps: 50,
      mode: "both",
    });
    expect(q.crossCheck.agreed).toBe(true);
    expect(q.crossCheck.sorAmount).toBe(q.crossCheck.directAtSorBlock);
  }, 120_000);

  it("refuses a pair no pool joins, and the same token twice", async () => {
    const other = net.chainId === 177 ? MAINNET.tokens.WETH : undefined;
    if (other) {
      await expect(
        quote(deps, {
          tokenIn: whsk.address,
          tokenOut: other.address,
          tradeType: "EXACT_INPUT",
          amount: someWhsk,
          maxHops: 1,
          slippageBps: 50,
          mode: "direct",
        }),
      ).rejects.toThrow(QuoteError);
    }
    await expect(
      quote(deps, {
        tokenIn: whsk.address,
        tokenOut: whsk.address,
        tradeType: "EXACT_INPUT",
        amount: someWhsk,
        maxHops: 1,
        slippageBps: 50,
        mode: "direct",
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
  });

  if (net.chainId === 177) {
    it("a two-hop route through USDT equals QuoterV2's path quote", async () => {
      const weth = MAINNET.tokens.WETH;
      if (!weth) throw new Error("WETH configured on mainnet");
      const q = await quote(
        { ...deps, sor: null },
        {
          tokenIn: whsk.address,
          tokenOut: weth.address,
          tradeType: "EXACT_INPUT",
          amount: someWhsk,
          maxHops: 2,
          slippageBps: 50,
          mode: "direct",
        },
      );
      expect(q.best.route.pools).toHaveLength(2);
      const { encodePath } = await import("../../src/quote/maths.js");
      const path = encodePath(
        q.best.route.pools.map((p) => ({ tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee })),
      );
      const direct = (await rawCall(
        net.rpcUrl,
        q.block.number,
        net.contracts.quoterV2,
        quoterV2Abi,
        "quoteExactInput",
        [path, someWhsk],
      )) as readonly unknown[];
      expect(q.best.amountOut).toBe(direct[0]);
    });
  }
});
