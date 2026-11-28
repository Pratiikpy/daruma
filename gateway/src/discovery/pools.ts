// Every HSKSwap pool, found from the factory's own `PoolCreated` logs (the source of truth) and confirmed by the
// factory's `getPool`, so a spoofed or look-alike pool can never enter (Gateway weakness 8.8). The scan is paged
// within the RPC's range limit, halves a page the RPC refuses, and saves a checkpoint so a restart resumes.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getAddress, parseAbiItem, type Address } from "viem";
import { v3FactoryAbi } from "../chain/abis.js";
import type { ChainClient } from "../chain/client.js";

export interface DiscoveredPool {
  readonly address: Address;
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
  readonly tickSpacing: number;
  /** The block the factory created it in. */
  readonly createdAt: string;
}

export interface PoolIndex {
  readonly chainId: number;
  readonly factory: Address;
  /** Every block up to and including this one has been scanned. */
  readonly scannedTo: string;
  readonly pools: readonly DiscoveredPool[];
}

const poolCreated = parseAbiItem(
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
);

/** Whether an RPC error means "that range is too large" (HSK Chain answers "block range too large", code -32602). */
export function isRangeError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.message} ${String((error as { details?: unknown }).details ?? "")}`
      : String(error);
  return /block range|range too large|limit exceeded|too many results|query returned more than/i.test(text);
}

export interface ScanOptions {
  readonly toBlock?: bigint;
  readonly onPage?: (info: { from: bigint; to: bigint; found: number }) => void;
}

/**
 * Scan the factory's logs from `index.scannedTo + 1` (or the deployment block) to `toBlock`, and add every pool the
 * factory confirms. Returns a new index; the input is not changed.
 */
export async function scanPools(
  client: ChainClient,
  index: PoolIndex | null,
  options: ScanOptions = {},
): Promise<PoolIndex> {
  const net = client.net;
  const factory = net.contracts.v3Factory;
  if (index !== null && (index.chainId !== net.chainId || index.factory !== factory)) {
    throw new Error("the pool index belongs to another network or factory");
  }
  const head = options.toBlock ?? (await client.head()).number;
  let from = index === null ? net.factoryDeployBlock : BigInt(index.scannedTo) + 1n;
  const found: DiscoveredPool[] = [...(index?.pools ?? [])];
  let page = net.maxLogRange;
  while (from <= head) {
    const to = from + page - 1n > head ? head : from + page - 1n;
    let logs;
    try {
      logs = await client.public.getLogs({
        address: factory,
        event: poolCreated,
        fromBlock: from,
        toBlock: to,
        strict: true,
      });
    } catch (error) {
      if (isRangeError(error) && page > 1n) {
        page = page / 2n;
        continue;
      }
      throw error;
    }
    for (const log of logs) {
      const a = log.args;
      found.push({
        address: getAddress(a.pool),
        token0: getAddress(a.token0),
        token1: getAddress(a.token1),
        fee: a.fee,
        tickSpacing: a.tickSpacing,
        createdAt: (log.blockNumber ?? to).toString(),
      });
    }
    options.onPage?.({ from, to, found: logs.length });
    from = to + 1n;
  }
  const confirmed = await confirmPools(client, dedupe(found), head);
  return { chainId: net.chainId, factory, scannedTo: head.toString(), pools: confirmed };
}

function dedupe(pools: readonly DiscoveredPool[]): DiscoveredPool[] {
  const byAddress = new Map<string, DiscoveredPool>();
  for (const p of pools) byAddress.set(p.address.toLowerCase(), p);
  return [...byAddress.values()];
}

/** Keep only pools the factory itself names for their tokens and fee. */
export async function confirmPools(
  client: ChainClient,
  pools: readonly DiscoveredPool[],
  atBlock: bigint,
): Promise<DiscoveredPool[]> {
  const out: DiscoveredPool[] = [];
  const BATCH = 100;
  for (let i = 0; i < pools.length; i += BATCH) {
    const batch = pools.slice(i, i + BATCH);
    const named = await client.public.multicall({
      blockNumber: atBlock,
      allowFailure: false,
      contracts: batch.map(
        (p) =>
          ({
            address: client.net.contracts.v3Factory,
            abi: v3FactoryAbi,
            functionName: "getPool",
            args: [p.token0, p.token1, p.fee],
          }) as const,
      ),
    });
    batch.forEach((p, j) => {
      if (getAddress(named[j] as Address) === p.address) out.push(p);
    });
  }
  return out;
}

/** Read a saved index, or null when there is none yet. */
export async function loadIndex(path: string): Promise<PoolIndex | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as PoolIndex;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Save an index atomically: written beside, then renamed over the old one. */
export async function saveIndex(path: string, index: PoolIndex): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(index, null, 2), "utf8");
  await rename(tmp, path);
}
