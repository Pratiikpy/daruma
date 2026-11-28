// The gateway's state for one network: the chain client, readiness, the pools to consider (configured and
// discovered), a token cache keyed by address and code hash, and the router. The HTTP layer reads only this.
import { getAddress, keccak256, type Address } from "viem";
import { createChainClient, type BlockRef, type ChainClient } from "./chain/client.js";
import type { NetworkConfig } from "./config/networks.js";
import { loadIndex, saveIndex, scanPools, type PoolIndex } from "./discovery/pools.js";
import { readTokens, type TokenInfo } from "./reads/pools.js";
import { quoteTtlBlocks } from "./quote/maths.js";
import { createSor } from "./quote/sor.js";
import type { QuoteDeps } from "./quote/service.js";
import { verifyNetwork, type Readiness } from "./startup/verify.js";

export interface GatewayOptions {
  /** Where the pool index is kept between runs. */
  readonly indexPath: string;
  /** Whether to build HSKSwap's router for second opinions (it loads ethers v5 and the SDK). */
  readonly withSor: boolean;
  /** Whether `start` brings the pool index up to date (a full first scan takes minutes). Default true. */
  readonly discoverOnStart?: boolean;
}

export class Gateway {
  readonly client: ChainClient;
  private readiness: Readiness | null = null;
  private index: PoolIndex | null = null;
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly sor: QuoteDeps["sor"];
  private scanning: Promise<void> | null = null;

  constructor(
    readonly net: NetworkConfig,
    private readonly options: GatewayOptions,
    client?: ChainClient,
  ) {
    this.client = client ?? createChainClient(net);
    this.sor = options.withSor ? createSor(net) : null;
  }

  /** Verify the network, load the saved pool index, and bring it up to date in the background. */
  async start(): Promise<Readiness> {
    this.readiness = await verifyNetwork(this.client);
    this.index = await loadIndex(this.options.indexPath);
    if (this.options.discoverOnStart !== false) {
      // in the background: readiness does not wait for it, and a failure is reported, not thrown
      this.refreshPools().catch(() => {});
    }
    return this.readiness;
  }

  /** Scan the factory's logs from where the index stopped; one scan at a time. */
  refreshPools(): Promise<void> {
    if (this.scanning === null) {
      this.scanning = scanPools(this.client, this.index)
        .then(async (next) => {
          this.index = next;
          await saveIndex(this.options.indexPath, next);
        })
        .finally(() => {
          this.scanning = null;
        });
    }
    return this.scanning;
  }

  ready(): Readiness | null {
    return this.readiness;
  }

  poolIndex(): PoolIndex | null {
    return this.index;
  }

  /** Configured pools first, then every discovered one, without repeats. */
  pools(): Address[] {
    const seen = new Set<string>();
    const out: Address[] = [];
    for (const a of [...this.net.pools.map((p) => p.address), ...(this.index?.pools ?? []).map((p) => p.address)]) {
      const k = a.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(getAddress(a));
      }
    }
    return out;
  }

  /** A token's metadata, read once per address and code hash; a changed code hash is read again. */
  async token(address: Address, pin?: BlockRef): Promise<TokenInfo> {
    const at = pin ?? (await this.client.head());
    const cached = this.tokens.get(address.toLowerCase());
    if (cached !== undefined) {
      const code = await this.client.public.getCode({ address, blockNumber: at.number });
      if (code !== undefined && keccak256(code) === cached.codeHash) return cached;
    }
    const [info] = await readTokens(this.client, at, [address]);
    if (info === undefined) throw new Error(`UNKNOWN_TOKEN: ${address}`);
    this.tokens.set(address.toLowerCase(), info);
    return info;
  }

  blockTimeMs(): number {
    return this.readiness?.blockTimeMs?.mean ?? 2000;
  }

  quoteTtlBlocks(): number {
    return quoteTtlBlocks(this.blockTimeMs());
  }

  quoteDeps(): QuoteDeps {
    return {
      client: this.client,
      pools: () => this.pools(),
      decimals: async (t) => (await this.token(t)).decimals,
      sor: this.sor,
      blockTimeMs: () => this.blockTimeMs(),
    };
  }
}
