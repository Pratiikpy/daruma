// The gateway's state for one network: the chain client, readiness, the pools to consider (configured and
// discovered), a token cache keyed by address and code hash, and the router. The HTTP layer reads only this.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, keccak256, type Address } from "viem";
import { createChainClient, type BlockRef, type ChainClient } from "./chain/client.js";
import type { NetworkConfig } from "./config/networks.js";
import { loadIndex, saveIndex, scanPools, type PoolIndex } from "./discovery/pools.js";
import { readTokens, type TokenInfo } from "./reads/pools.js";
import { quoteTtlBlocks } from "./quote/maths.js";
import { createSor } from "./quote/sor.js";
import type { QuoteDeps } from "./quote/service.js";
import { verifyNetwork, type Readiness } from "./startup/verify.js";
import { Engine } from "./engine/engine.js";
import { Journal } from "./engine/journal.js";
import type { Wiring } from "./engine/calls.js";
import type { LocalAccount } from "viem";

export interface GatewayOptions {
  /** Where the pool index is kept between runs. */
  readonly indexPath: string;
  /** Whether to build HSKSwap's router for second opinions (it loads ethers v5 and the SDK). */
  readonly withSor: boolean;
  /** Whether `start` brings the pool index up to date (a full first scan takes minutes). Default true. */
  readonly discoverOnStart?: boolean;
  /** The transaction engine: the agent's key, the vault and book it may call, and where its journal lives. */
  readonly engine?: {
    readonly signer: LocalAccount;
    readonly wiring: Omit<Wiring, "chainId" | "agent">;
    readonly journalPath: string;
    readonly owner: string;
    /** The risk kernel's approval key; without it any caller with the token could approve (tests only). */
    readonly approvalKey?: Uint8Array;
  };
}

export class Gateway {
  readonly client: ChainClient;
  private readiness: Readiness | null = null;
  private index: PoolIndex | null = null;
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly sor: QuoteDeps["sor"];
  private scanning: Promise<void> | null = null;
  private engineInstance: Engine | null = null;
  private engineTimer: NodeJS.Timeout | null = null;
  private lock: string | null = null;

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
    if (this.readiness.ready) this.startEngine();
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

  /** The engine, when an agent key is configured. */
  engine(): Engine | null {
    return this.engineInstance;
  }

  /** Start the engine's loop: one pass a block. Each pass's failure is recorded by the engine, never thrown here. */
  private startEngine(): void {
    const e = this.options.engine;
    if (e === undefined) return;
    this.lock = takeKeyLock(this.net.chainId, e.signer.address);
    const journal = new Journal(e.journalPath, `${this.net.chainId}:${e.signer.address}`, e.owner);
    this.engineInstance = new Engine({
      client: this.client,
      journal,
      wiring: { chainId: this.net.chainId, agent: e.signer.address, vault: e.wiring.vault, book: e.wiring.book },
      signer: e.signer,
      ...(e.approvalKey === undefined ? {} : { approvalKey: e.approvalKey }),
    });
    let running = false;
    this.engineTimer = setInterval(
      () => {
        if (running || this.engineInstance === null) return;
        running = true;
        this.engineInstance
          .tick()
          .catch((error: unknown) =>
            journal.event("engine.pass-failed", { error: error instanceof Error ? error.message : String(error) }),
          )
          .finally(() => {
            running = false;
          });
      },
      Math.min(5_000, Math.max(500, this.blockTimeMs())),
    );
    this.engineTimer.unref();
  }

  stop(): void {
    if (this.engineTimer !== null) clearInterval(this.engineTimer);
    this.engineInstance?.journal.close();
    if (this.lock !== null) releaseKeyLock(this.lock);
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
    return this.readiness?.blockTimeMs?.median ?? 2000;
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

/**
 * One engine per key on this machine, whatever journal file it was given: a lock file named by chain and key, holding
 * the process id. A lock left by a process that is gone is taken over.
 */
export function takeKeyLock(chainId: number, agent: string): string {
  const path = join(tmpdir(), `daruma-engine-${chainId}-${agent.toLowerCase()}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8"));
      if (Number.isInteger(holder) && holder > 0 && alive(holder)) {
        throw new Error(`LEASE_NOT_HELD: process ${holder} already runs the engine for this key`);
      }
      rmSync(path, { force: true });
    }
  }
  throw new Error("LEASE_NOT_HELD: the engine lock could not be taken");
}

export function releaseKeyLock(path: string): void {
  try {
    if (Number(readFileSync(path, "utf8")) === process.pid) rmSync(path, { force: true });
  } catch {
    // already gone
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
