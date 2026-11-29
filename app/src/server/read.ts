/**
 * The live card's facts, read from HSK Chain at one block: the vault, each listed pool's position and price, and the
 * world reference the vault itself reads. Nothing comes from the agent or the keeper, so the card shows what the chain
 * shows even when they are down.
 *
 * One request a block (Z7b): every changing fact, the block's number and its time are one Multicall3 call, so they all
 * come from the same block. What never changes is read once per vault: the chain id, the vault's quote token and
 * reference feed (immutables), the quote token's symbol and decimals, and each listed pool with its asset (the pool list
 * only grows, `VaultAdmin.listPool` pushes). Measured before this: nine requests a block, six of them one after another.
 */
import "server-only";
import type { Mode } from "../lib/mode";
import { readMode } from "./nodeMode";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import {
  erc20Abi,
  getAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type ContractFunctionParameters,
  type PublicClient,
} from "viem";
import type { CardFacts, PositionFacts } from "../lib/card";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MULTICALL3_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
  "function getEthBalance(address addr) view returns (uint256)",
]);

interface ListedPool {
  readonly pool: Address;
  readonly asset: Address;
  readonly assetIsToken0: boolean;
  readonly symbol: string;
  readonly decimals: number;
}

/** What never changes for a vault on one chain, read once. */
interface Fixed {
  readonly chainId: number;
  /** Paper on a fork's node, live otherwise (`lib/mode.ts`). */
  readonly mode: Mode;
  readonly quote: Address;
  readonly feed: Address;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  pools: ListedPool[];
  /** The agent as last read: its gas balance rides in the block's one call, checked against the agent read with it. */
  agent: Address;
}

const FIXED = new WeakMap<PublicClient, Map<Address, Fixed>>();

type At = { readonly blockNumber: bigint } | { readonly blockTag: "latest" };

async function fixedFor(client: PublicClient, vault: Address): Promise<Fixed> {
  const known = FIXED.get(client)?.get(vault);
  if (known !== undefined) return known;
  const v = { address: vault, abi: mandateVaultAbi } as const;
  const [quote, feed] = await client.multicall({
    contracts: [
      { ...v, functionName: "QUOTE" },
      { ...v, functionName: "REFERENCE" },
    ],
    allowFailure: false,
  });
  const [quoteSymbol, quoteDecimals] = await client.multicall({
    contracts: [
      { address: quote, abi: erc20Abi, functionName: "symbol" },
      { address: quote, abi: erc20Abi, functionName: "decimals" },
    ],
    allowFailure: false,
  });
  const fixed: Fixed = {
    chainId: client.chain?.id ?? (await client.getChainId()),
    mode: await readMode(client),
    quote: getAddress(quote),
    feed: getAddress(feed),
    quoteSymbol,
    quoteDecimals,
    pools: [],
    agent: zeroAddress,
  };
  const byVault = FIXED.get(client) ?? new Map<Address, Fixed>();
  byVault.set(vault, fixed);
  FIXED.set(client, byVault);
  return fixed;
}

/** The pools listed since the last read, appended in the vault's own order (two requests, only when one was listed). */
async function listNew(client: PublicClient, vault: Address, fixed: Fixed, count: bigint, at: At): Promise<void> {
  const v = { address: vault, abi: mandateVaultAbi, ...at } as const;
  const from = fixed.pools.length;
  if (BigInt(from) >= count) return;
  const idx = Array.from({ length: Number(count) - from }, (_, k) => BigInt(from + k));
  const pools = await client.multicall({
    contracts: idx.map((i) => ({ ...v, functionName: "poolList", args: [i] }) as const),
    allowFailure: false,
    ...at,
  });
  const cfgs = await client.multicall({
    contracts: pools.map((p) => ({ ...v, functionName: "pools", args: [p] }) as const),
    allowFailure: false,
    ...at,
  });
  const meta = await client.multicall({
    contracts: cfgs.flatMap((c) => [
      { address: c.asset, abi: erc20Abi, functionName: "symbol" } as const,
      { address: c.asset, abi: erc20Abi, functionName: "decimals" } as const,
    ]),
    allowFailure: false,
    ...at,
  });
  pools.forEach((p, k) => {
    const c = cfgs[k];
    if (c === undefined) return;
    fixed.pools.push({
      pool: getAddress(p),
      asset: getAddress(c.asset),
      assetIsToken0: c.assetIsToken0,
      symbol: String(meta[2 * k]),
      decimals: Number(meta[2 * k + 1]),
    });
  });
}

/** Every changing fact in one call, at `block` or at the head (whose number the call itself returns). */
async function oneCall(client: PublicClient, vault: Address, fixed: Fixed, at: At) {
  const v = { address: vault, abi: mandateVaultAbi } as const;
  const mc = { address: MULTICALL3, abi: MULTICALL3_ABI } as const;
  // a mixed list: each result is read below by its place in it
  const contracts: ContractFunctionParameters[] = [
    { ...mc, functionName: "getBlockNumber" },
    { ...mc, functionName: "getCurrentBlockTimestamp" },
    { ...mc, functionName: "getEthBalance", args: [fixed.agent] },
    { ...v, functionName: "poolCount" },
    // the vault's valuation reverts while a held asset's TWAP is unavailable; the card shows the rest without it
    { ...v, functionName: "nav" },
    { ...v, functionName: "paused" },
    { ...v, functionName: "entriesPaused" },
    { ...v, functionName: "currentMandate" },
    { ...v, functionName: "riskState" },
    { ...v, functionName: "owner" },
    { ...v, functionName: "guardian" },
    { ...v, functionName: "agentState" },
    { ...v, functionName: "entriesPausedReason" },
    { address: fixed.quote, abi: erc20Abi, functionName: "balanceOf", args: [vault] },
    ...fixed.pools.flatMap(
      (p) =>
        [
          { ...v, functionName: "positions", args: [p.asset] },
          { address: p.pool, abi: POOL_ABI, functionName: "slot0" },
          { address: fixed.feed, abi: referenceFeedAbi, functionName: "read", args: [p.pool] },
        ] as const,
    ),
  ];
  const results = await client.multicall({ contracts, allowFailure: true, ...at });
  // every read but the valuation must succeed, as one: a failed read fails the card, never shows a part of it
  const NAV = 4;
  results.forEach((r, i) => {
    if (r.status === "failure" && i !== NAV) throw r.error;
  });
  const ok = <T>(i: number): T => (results[i] as unknown as { result: T }).result;
  return {
    block: ok<bigint>(0),
    time: ok<bigint>(1),
    agentGas: ok<bigint>(2),
    poolCount: ok<bigint>(3),
    nav: results[NAV]?.status === "success" ? (results[NAV].result as bigint) : null,
    paused: ok<boolean>(5),
    entriesPaused: ok<boolean>(6),
    mandate: ok<{
      maxTradesPerDay: number;
      dailyNotionalQuote: bigint;
      dailyCostQuote: bigint;
      dailyLossBps: number;
      expiry: bigint;
      maxTradeQuote: bigint;
      stopLossBps: number;
      heartbeatTimeout: number;
    }>(7),
    risk: ok<readonly bigint[] & readonly number[]>(8) as unknown as readonly (bigint | number)[],
    owner: ok<Address>(9),
    guardian: ok<Address>(10),
    agent: ok<readonly [Address, bigint | number]>(11),
    why: ok<`0x${string}`>(12),
    cash: ok<bigint>(13),
    pools: fixed.pools.map((_, k) => ({
      pos: ok<readonly [bigint, bigint]>(14 + 3 * k),
      slot0: ok<readonly [bigint, number]>(15 + 3 * k),
      ref: ok<readonly [number, bigint, boolean]>(16 + 3 * k),
    })),
  };
}

/**
 * The card's facts at `block`, or at the head when no block is given. One request when nothing about the vault's
 * listing or agent changed since the last read; a newly listed pool or a new agent costs a request or two more, once.
 */
export async function readCardFacts(client: PublicClient, vault: Address, block?: bigint): Promise<CardFacts> {
  const address = getAddress(vault);
  const fixed = await fixedFor(client, address);
  let at: At = block === undefined ? { blockTag: "latest" } : { blockNumber: block };
  let r = await oneCall(client, address, fixed, at);
  // pinned from here on, so a second call reads the same block as the first
  at = { blockNumber: r.block };
  if (r.poolCount !== BigInt(fixed.pools.length)) {
    await listNew(client, address, fixed, r.poolCount, at);
    r = await oneCall(client, address, fixed, at);
  }
  let agentGas = r.agentGas;
  const agent = getAddress(r.agent[0]);
  if (agent !== fixed.agent) {
    fixed.agent = agent;
    agentGas = await client.getBalance({ address: agent, ...at });
  }
  const positions: PositionFacts[] = fixed.pools.map((p, k) => {
    const x = r.pools[k];
    if (x === undefined) throw new Error(`pool ${p.pool} was not read`);
    return {
      asset: p.asset,
      symbol: p.symbol,
      assetDecimals: p.decimals,
      assetIsToken0: p.assetIsToken0,
      pool: p.pool,
      qty: x.pos[0],
      cost: x.pos[1],
      poolTick: x.slot0[1],
      worldTick: x.ref[0],
      worldFresh: x.ref[2],
    };
  });
  const risk = r.risk;
  return {
    chainId: fixed.chainId,
    mode: fixed.mode,
    vault: address,
    block: r.block,
    blockTime: Number(r.time),
    quoteSymbol: fixed.quoteSymbol,
    quoteDecimals: fixed.quoteDecimals,
    cash: r.cash,
    navAtTwap: r.nav,
    paused: r.paused,
    entriesPaused: r.entriesPaused,
    positions,
    mandate: {
      maxTradesPerDay: r.mandate.maxTradesPerDay,
      dailyNotionalQuote: r.mandate.dailyNotionalQuote,
      dailyCostQuote: r.mandate.dailyCostQuote,
      dailyLossBps: r.mandate.dailyLossBps,
      expiry: Number(r.mandate.expiry),
      maxTradeQuote: r.mandate.maxTradeQuote,
      stopLossBps: r.mandate.stopLossBps,
      heartbeatTimeout: r.mandate.heartbeatTimeout,
    },
    roles: {
      owner: getAddress(r.owner),
      guardian: /^0x0{40}$/i.test(r.guardian) ? null : getAddress(r.guardian),
      agent,
      agentExpiry: Number(r.agent[1]),
      agentGas,
      // bytes32 text, NUL-padded
      entriesPausedReason: Buffer.from(r.why.slice(2), "hex").toString("utf8").replace(/\0+$/, ""),
    },
    risk: {
      day: Number(risk[0]),
      dayTrades: risk[3] as number,
      dayNotional: risk[1] as bigint,
      dayCost: risk[2] as bigint,
      dayStartNav: risk[5] as bigint,
      ladderStep: risk[8] as number,
      lastHeartbeat: Number(risk[10]),
    },
  };
}
