// W1: every read the gateway makes equals a direct `eth_call` at the same block, on mainnet and on testnet.
import { describe, expect, it } from "vitest";
import { erc20Abi, tickLensAbi, v3PoolAbi } from "../../src/chain/abis.js";
import { createChainClient } from "../../src/chain/client.js";
import { MAINNET, TESTNET, type NetworkConfig } from "../../src/config/networks.js";
import { liquidityRanges, readDepth, wordOf } from "../../src/reads/depth.js";
import { confirmPin, readBalances, readPools, readTokens } from "../../src/reads/pools.js";
import { meanTickFromCumulatives, readTwap } from "../../src/reads/twap.js";
import { rawCall } from "./helpers.js";

describe.each([MAINNET, TESTNET] as NetworkConfig[])("reads on $name", (net) => {
  const client = createChainClient(net);

  it("pool state equals direct eth_call at the same block, and the pin holds", async () => {
    const pin = await client.head();
    const pools = await readPools(
      client,
      pin,
      net.pools.map((p) => p.address),
    );
    for (const p of pools) {
      const slot0 = (await rawCall(net.rpcUrl, pin.number, p.address, v3PoolAbi, "slot0")) as readonly unknown[];
      expect(p.sqrtPriceX96).toBe(slot0[0]);
      expect(p.tick).toBe(slot0[1]);
      expect(p.observationCardinality).toBe(slot0[3]);
      expect(p.unlocked).toBe(slot0[6]);
      expect(p.liquidity).toBe(await rawCall(net.rpcUrl, pin.number, p.address, v3PoolAbi, "liquidity"));
      expect(p.fee).toBe(await rawCall(net.rpcUrl, pin.number, p.address, v3PoolAbi, "fee"));
      expect(p.balance0).toBe(await rawCall(net.rpcUrl, pin.number, p.token0, erc20Abi, "balanceOf", [p.address]));
      expect(p.balance1).toBe(await rawCall(net.rpcUrl, pin.number, p.token1, erc20Abi, "balanceOf", [p.address]));
      const cfg = net.pools.find((c) => c.address === p.address);
      expect(p.token0).toBe(cfg?.token0);
      expect(p.token1).toBe(cfg?.token1);
    }
    await confirmPin(client, pin);
  });

  it("token metadata equals the token's own answers", async () => {
    const pin = await client.head();
    const tokens = Object.values(net.tokens);
    const infos = await readTokens(
      client,
      pin,
      tokens.map((t) => t.address),
    );
    for (const [i, info] of infos.entries()) {
      const t = tokens[i];
      expect(info.decimals).toBe(t?.decimals);
      expect(info.decimals).toBe(await rawCall(net.rpcUrl, pin.number, info.address, erc20Abi, "decimals"));
      expect(info.symbol).toBe(await rawCall(net.rpcUrl, pin.number, info.address, erc20Abi, "symbol"));
      expect(info.codeHash).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it("balances equal direct reads", async () => {
    const pin = await client.head();
    const pool = net.pools[0];
    if (!pool) throw new Error("no pool configured");
    const tokens = [pool.token0, pool.token1];
    const balances = await readBalances(client, pin, pool.address, tokens);
    for (const [i, token] of tokens.entries()) {
      expect(balances[i]).toBe(await rawCall(net.rpcUrl, pin.number, token, erc20Abi, "balanceOf", [pool.address]));
    }
  });

  it("the TWAP equals the mean of a direct observe at the same block, rounded as the vault rounds", async () => {
    const pin = await client.head();
    for (const p of net.pools) {
      const twap = await readTwap(client, pin, p.address, 300);
      const [cumulatives] = (await rawCall(net.rpcUrl, pin.number, p.address, v3PoolAbi, "observe", [[300, 0]])) as [
        readonly bigint[],
      ];
      const expected = meanTickFromCumulatives(cumulatives[0] as bigint, cumulatives[1] as bigint, 300);
      expect(twap).toEqual({ ok: true, tick: expected, window: 300, endSecondsAgo: 0 });
    }
  });

  it("a window longer than the history is reported, not thrown", async () => {
    const pin = await client.head();
    const p = net.pools[0];
    if (!p) throw new Error("no pool configured");
    const twap = await readTwap(client, pin, p.address, 4_000_000_000 - 1);
    expect(twap.ok).toBe(false);
  });

  it("depth equals TickLens read directly, and the active range holds the pool's liquidity", async () => {
    const pin = await client.head();
    const p = net.pools[0];
    if (!p) throw new Error("no pool configured");
    const [state] = await readPools(client, pin, [p.address]);
    if (!state) throw new Error("pool not read");
    const ticks = await readDepth(client, pin, p.address, state.tick, state.tickSpacing, 1);
    const center = wordOf(state.tick, state.tickSpacing);
    const direct: { tick: number; liquidityNet: bigint; liquidityGross: bigint }[] = [];
    for (let w = center - 1; w <= center + 1; w++) {
      const r = (await rawCall(net.rpcUrl, pin.number, net.contracts.tickLens, tickLensAbi, "getPopulatedTicksInWord", [
        p.address,
        w,
      ])) as readonly { tick: number; liquidityNet: bigint; liquidityGross: bigint }[];
      direct.push(...r.map((t) => ({ tick: t.tick, liquidityNet: t.liquidityNet, liquidityGross: t.liquidityGross })));
    }
    expect(ticks).toEqual(direct.sort((x, y) => x.tick - y.tick));
    const ranges = liquidityRanges(ticks, state.tick, state.liquidity);
    const active = ranges.find((r) => r.lowerTick <= state.tick && state.tick < r.upperTick);
    if (active) expect(active.liquidity).toBe(state.liquidity);
    for (const r of ranges) expect(r.liquidity >= 0n).toBe(true);
  });
});
