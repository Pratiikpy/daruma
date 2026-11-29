/**
 * The vault's settings as the controls need them, read from the chain at one block: the mandate, a queued loosening,
 * the listed pools, the owner and the signature nonce. A proposal is always made against this, never against an older
 * block.
 *
 * One request a block, shared (Z7b): every changing fact and the block's number and time are one Multicall3 call; what
 * never changes (the chain id, the quote token, its symbol and decimals, the loosening delay, each listed pool's asset
 * symbol) is read once. Callers at the same moment share one read, and a read of the head is reused for a second, less
 * than a block, so a page polling the queued changes costs nothing more for each visitor. Measured before: eight
 * requests a call, every 15 s for every open chat page.
 */
import "server-only";
import { mandateVaultAbi } from "@daruma/abi";
import { erc20Abi, getAddress, parseAbi, type Address, type ContractFunctionParameters, type PublicClient } from "viem";
import type { Mandate } from "../lib/controls/mandate";
import type { AssetState, VaultState } from "../lib/controls/proposal";
import type { QueuedFacts } from "../lib/controls/queued";

export interface ControlFacts extends VaultState {
  readonly chainId: number;
  readonly vault: Address;
  readonly owner: Address;
  /** The guardian, who may pause, stop an asset and cancel a queued change; null when none is set. */
  readonly guardian: Address | null;
  readonly sigNonce: bigint;
  readonly block: bigint;
  readonly blockTime: number;
  /** The queued loosening and the queued pool in full, for the queued-changes list. */
  readonly pending: Omit<QueuedFacts, "now" | "mandate">;
}

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MULTICALL3_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);

interface Fixed {
  readonly chainId: number;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  readonly loosenDelay: number;
  /** Each listed pool and its asset's symbol, in the vault's order (the list only grows). */
  readonly pools: { pool: Address; symbol: string }[];
}

interface Slots {
  readonly fixed: Map<string, Fixed>;
  readonly head: Map<string, { readonly at: number; readonly facts: Promise<ControlFacts> }>;
}

/** Kept on `globalThis`, as the live service is: Next.js may load this module once per route. */
const slots = ((globalThis as unknown as { __darumaControls?: Slots }).__darumaControls ??= {
  fixed: new Map(),
  head: new Map(),
});

/** A read of the head is shared for this long: less than one block (2 s), so no caller sees an older block. */
const SHARE_HEAD_MS = 1_000;

type At = { readonly blockNumber: bigint } | { readonly blockTag: "latest" };

async function fixedFor(client: PublicClient, vault: Address): Promise<Fixed> {
  const key = `${client.uid}:${vault}`;
  const known = slots.fixed.get(key);
  if (known !== undefined) return known;
  const v = { address: vault, abi: mandateVaultAbi } as const;
  const [quote, loosenDelay] = await client.multicall({
    contracts: [
      { ...v, functionName: "QUOTE" },
      { ...v, functionName: "LOOSEN_DELAY" },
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
    quoteSymbol,
    quoteDecimals,
    loosenDelay: Number(loosenDelay),
    pools: [],
  };
  slots.fixed.set(key, fixed);
  return fixed;
}

async function listNew(client: PublicClient, vault: Address, fixed: Fixed, count: bigint, at: At): Promise<void> {
  const from = fixed.pools.length;
  if (BigInt(from) >= count) return;
  const v = { address: vault, abi: mandateVaultAbi, ...at } as const;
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
  const symbols = await client.multicall({
    contracts: cfgs.map((c) => ({ address: c.asset, abi: erc20Abi, functionName: "symbol" }) as const),
    allowFailure: false,
    ...at,
  });
  pools.forEach((p, k) => fixed.pools.push({ pool: getAddress(p), symbol: String(symbols[k]) }));
}

async function oneCall(client: PublicClient, vault: Address, fixed: Fixed, at: At) {
  const v = { address: vault, abi: mandateVaultAbi } as const;
  const mc = { address: MULTICALL3, abi: MULTICALL3_ABI } as const;
  // a mixed list: each result is read below by its place in it
  const contracts: ContractFunctionParameters[] = [
    { ...mc, functionName: "getBlockNumber" },
    { ...mc, functionName: "getCurrentBlockTimestamp" },
    { ...v, functionName: "poolCount" },
    // only an amount-based loss limit needs the vault's valuation, which reverts while a TWAP is unavailable: a
    // pause or a stop must still work then
    { ...v, functionName: "nav" },
    { ...v, functionName: "entriesPaused" },
    { ...v, functionName: "currentMandate" },
    { ...v, functionName: "queuedMandate" },
    { ...v, functionName: "owner" },
    { ...v, functionName: "sigNonce" },
    { ...v, functionName: "pendingPoolState" },
    { ...v, functionName: "guardian" },
    ...fixed.pools.map((p) => ({ ...v, functionName: "pools", args: [p.pool] })),
  ];
  const results = await client.multicall({ contracts, allowFailure: true, ...at });
  const NAV = 3;
  results.forEach((r, i) => {
    if (r.status === "failure" && i !== NAV) throw r.error;
  });
  const ok = <T>(i: number): T => (results[i] as unknown as { result: T }).result;
  return {
    block: ok<bigint>(0),
    time: ok<bigint>(1),
    poolCount: ok<bigint>(2),
    nav: results[NAV]?.status === "success" ? (results[NAV].result as bigint) : null,
    entriesPaused: ok<boolean>(4),
    mandate: ok<Mandate>(5),
    queued: ok<readonly [Mandate, bigint]>(6),
    owner: ok<Address>(7),
    sigNonce: ok<bigint>(8),
    pool: ok<readonly [Address, bigint, bigint]>(9),
    guardian: ok<Address>(10),
    cfgs: fixed.pools.map((_, k) => ok<{ enabled: boolean; sellOnly: boolean; minLiquidity: bigint }>(11 + k)),
  };
}

async function readAt(client: PublicClient, vault: Address, block: bigint | undefined): Promise<ControlFacts> {
  const address = getAddress(vault);
  const fixed = await fixedFor(client, address);
  let at: At = block === undefined ? { blockTag: "latest" } : { blockNumber: block };
  let r = await oneCall(client, address, fixed, at);
  at = { blockNumber: r.block };
  if (r.poolCount !== BigInt(fixed.pools.length)) {
    await listNew(client, address, fixed, r.poolCount, at);
    r = await oneCall(client, address, fixed, at);
  }
  const assets: AssetState[] = fixed.pools.map((p, k) => {
    const cfg = r.cfgs[k];
    if (cfg === undefined) throw new Error(`pool ${p.pool} was not read`);
    return {
      symbol: p.symbol,
      pool: p.pool,
      enabled: cfg.enabled,
      sellOnly: cfg.sellOnly,
      minLiquidity: cfg.minLiquidity,
    };
  });
  const [pending, loosenAt] = r.queued;
  const [pendingPool, pendingMinLiquidity, poolAt] = r.pool;
  const poolSymbol = poolAt === 0n ? null : (assets.find((a) => a.pool === getAddress(pendingPool))?.symbol ?? null);
  return {
    chainId: fixed.chainId,
    vault: address,
    owner: getAddress(r.owner),
    guardian: /^0x0{40}$/i.test(r.guardian) ? null : getAddress(r.guardian),
    sigNonce: r.sigNonce,
    block: r.block,
    blockTime: Number(r.time),
    mandate: r.mandate,
    nav: r.nav,
    quoteDecimals: fixed.quoteDecimals,
    quoteSymbol: fixed.quoteSymbol,
    assets,
    loosenDelay: fixed.loosenDelay,
    queued: loosenAt === 0n ? null : { version: pending.version, at: Number(loosenAt) },
    entriesPaused: r.entriesPaused,
    pending: {
      queuedMandate: loosenAt === 0n ? null : { mandate: pending, at: Number(loosenAt) },
      queuedPool:
        poolAt === 0n
          ? null
          : {
              pool: getAddress(pendingPool),
              symbol: poolSymbol,
              minLiquidity: pendingMinLiquidity,
              at: Number(poolAt),
            },
    },
  };
}

/**
 * The control facts at `block`, or at the head. A read of the head made less than a second ago (or still in flight) is
 * shared, so every visitor asking at the same moment gets the same block from one request; a failed read is never
 * shared, so the next caller reads again.
 */
export async function readControlFacts(client: PublicClient, vault: Address, block?: bigint): Promise<ControlFacts> {
  if (block !== undefined) return readAt(client, vault, block);
  const key = `${client.uid}:${getAddress(vault)}`;
  const shared = slots.head.get(key);
  if (shared !== undefined && Date.now() - shared.at < SHARE_HEAD_MS) return shared.facts;
  const facts = readAt(client, vault, undefined);
  slots.head.set(key, { at: Date.now(), facts });
  facts.catch(() => {
    if (slots.head.get(key)?.facts === facts) slots.head.delete(key);
  });
  return facts;
}

/** For tests: forget everything read. */
export function resetControlReads(): void {
  slots.fixed.clear();
  slots.head.clear();
}
