/**
 * Readings at past blocks, for the charts the app draws (PRD C7, F45). Both public RPCs serve historical state (the
 * mainnet pool's tick read now, a day back and a million blocks back differ; probed 2026-11-29), so a chart is the
 * chain's own values at evenly spaced blocks over the last day: the vault's cash and positions, each listed pool's
 * price and the world price the vault reads. One multicall per block; a block before the vault existed, or one whose
 * reads fail, is left out and the chart says how many readings it has. Nothing is interpolated or modelled.
 */
import "server-only";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { erc20Abi, getAddress, parseAbi, type Address, type PublicClient } from "viem";
import { priceAtTick, valueAt, type CardFacts, type Price } from "../lib/card";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

/** Readings over the last day. */
export const SAMPLES = 24;
const WINDOW_S = 86_400;

export interface PoolReading {
  readonly symbol: string;
  readonly assetDecimals: number;
  readonly pool: Price;
  /** Null when the world price on chain was stale at that block. */
  readonly world: Price | null;
}

export interface Reading {
  readonly block: bigint;
  readonly time: number;
  /** Cash plus every position at the pool's price, in quote units. */
  readonly equity: bigint;
  readonly pools: readonly PoolReading[];
}

/** The blocks to read: `SAMPLES` of them, evenly spaced from a day before `head` to `head`, from the chain's own clock. */
async function sampleBlocks(client: PublicClient, head: bigint, headTime: number): Promise<bigint[]> {
  const probe = head > 1_000n ? head - 1_000n : 0n;
  const then = Number((await client.getBlock({ blockNumber: probe })).timestamp);
  const perBlock = Math.max(0.1, (headTime - then) / Number(head - probe));
  const span = BigInt(Math.ceil(WINDOW_S / perBlock));
  const from = head > span ? head - span : 0n;
  const step = (head - from) / BigInt(SAMPLES - 1);
  return Array.from({ length: SAMPLES }, (_v, i) => (i === SAMPLES - 1 ? head : from + step * BigInt(i)));
}

async function readAt(
  client: PublicClient,
  card: CardFacts,
  quote: Address,
  feed: Address,
  block: bigint,
): Promise<Reading | null> {
  const vault = getAddress(card.vault);
  const calls = [
    { address: quote, abi: erc20Abi, functionName: "balanceOf", args: [vault] } as const,
    ...card.positions.flatMap((p) => [
      { address: vault, abi: mandateVaultAbi, functionName: "positions", args: [getAddress(p.asset)] } as const,
      { address: getAddress(p.pool), abi: POOL_ABI, functionName: "slot0" } as const,
      { address: feed, abi: referenceFeedAbi, functionName: "read", args: [getAddress(p.pool)] } as const,
    ]),
  ];
  const [header, results] = await Promise.all([
    client.getBlock({ blockNumber: block }),
    client.multicall({ contracts: calls, allowFailure: true, blockNumber: block }),
  ]);
  const cash = results[0];
  if (cash === undefined || cash.status !== "success") return null; // before the vault existed, or a failed read
  let equity = cash.result as bigint;
  const pools: PoolReading[] = [];
  for (const [i, p] of card.positions.entries()) {
    const pos = results[1 + i * 3];
    const slot0 = results[2 + i * 3];
    const ref = results[3 + i * 3];
    if (pos?.status !== "success" || slot0?.status !== "success") return null;
    const tick = (slot0.result as readonly [bigint, number, ...unknown[]])[1];
    const poolPrice = priceAtTick(tick, p.assetIsToken0);
    const qty = (pos.result as readonly [bigint, ...unknown[]])[0];
    equity += valueAt(qty, poolPrice);
    const fresh = ref?.status === "success" ? (ref.result as readonly [number, bigint, boolean]) : null;
    pools.push({
      symbol: p.symbol,
      assetDecimals: p.assetDecimals,
      pool: poolPrice,
      world: fresh !== null && fresh[2] ? priceAtTick(fresh[0], p.assetIsToken0) : null,
    });
  }
  return { block, time: Number(header.timestamp), equity, pools };
}

interface Cached {
  readonly key: string;
  readonly at: number;
  readonly readings: readonly Reading[];
}
const g = globalThis as { __darumaHistory?: Cached };
/** Readings are kept for five minutes: a day's chart does not change within them, and the public RPC is shared. */
const KEEP_MS = 5 * 60_000;

export async function readHistory(client: PublicClient, card: CardFacts): Promise<readonly Reading[]> {
  const key = `${card.chainId}:${card.vault}`;
  const c = g.__darumaHistory;
  if (c !== undefined && c.key === key && Date.now() - c.at < KEEP_MS) return c.readings;
  const vault = getAddress(card.vault);
  const [quote, feed] = await Promise.all([
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "QUOTE", blockNumber: card.block }),
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "REFERENCE", blockNumber: card.block }),
  ]);
  const blocks = await sampleBlocks(client, card.block, card.blockTime);
  const readings: Reading[] = [];
  // in order, a few at a time: the public RPC answers 429 to a burst
  for (let i = 0; i < blocks.length; i += 4) {
    const batch = await Promise.all(blocks.slice(i, i + 4).map((b) => readAt(client, card, quote, feed, b)));
    for (const r of batch) if (r !== null) readings.push(r);
  }
  g.__darumaHistory = { key, at: Date.now(), readings };
  return readings;
}
