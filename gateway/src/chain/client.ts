// A chain client for one HSK Chain network: viem over the budgeted, retried fetch, and every read pinned to one
// block that is reported with it (invariant I6 of research/harvest/CHAIN_LAYER_SPEC.md).
import { createPublicClient, defineChain, http, type Chain, type PublicClient } from "viem";
import type { NetworkConfig } from "../config/networks.js";
import { budgetFor, createRpcFetch, TokenBucket, type RpcFetchOptions } from "./rpcFetch.js";

/** The block a set of reads was taken at. */
export interface BlockRef {
  readonly number: bigint;
  readonly hash: `0x${string}`;
  readonly timestamp: bigint;
}

export function chainOf(net: NetworkConfig): Chain {
  return defineChain({
    id: net.chainId,
    name: net.name,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [net.rpcUrl], ...(net.wsUrl ? { webSocket: [net.wsUrl] } : {}) } },
    contracts: { multicall3: { address: net.contracts.multicall3 } },
  });
}

export interface ChainClient {
  readonly net: NetworkConfig;
  readonly public: PublicClient;
  /** The head block now, as a pin for the reads that follow. */
  head(): Promise<BlockRef>;
  /** A block by tag (`safe`, `finalized`) or number. */
  block(at: "latest" | "safe" | "finalized" | bigint): Promise<BlockRef>;
}

export function createChainClient(net: NetworkConfig, fetchOptions: RpcFetchOptions = {}): ChainClient {
  const transport = http(net.rpcUrl, {
    // the retries live in the fetch below, where a revert can be told from a busy endpoint
    retryCount: 0,
    timeout: 60_000,
    fetchFn: createRpcFetch({ bucket: new TokenBucket(budgetFor(net.rpcUrl)), ...fetchOptions }),
  });
  const client = createPublicClient({ chain: chainOf(net), transport }) as PublicClient;

  const block = async (at: "latest" | "safe" | "finalized" | bigint): Promise<BlockRef> => {
    const b =
      typeof at === "bigint"
        ? await client.getBlock({ blockNumber: at, includeTransactions: false })
        : await client.getBlock({ blockTag: at, includeTransactions: false });
    if (b.number === null || b.hash === null) throw new Error(`block ${String(at)} is pending, not a pin`);
    return { number: b.number, hash: b.hash, timestamp: b.timestamp };
  };

  return { net, public: client, head: () => block("latest"), block };
}
