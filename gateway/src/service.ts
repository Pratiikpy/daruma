// The gateway's state for one network: the chain client, readiness, the pools to consider (configured and
// discovered), a token cache keyed by address and code hash, and the router. The HTTP layer reads only this.
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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
import { SafetyCache } from "./sim/safetyCache.js";
import { verifyNetwork, type Check, type Readiness } from "./startup/verify.js";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { Engine } from "./engine/engine.js";
import { Journal } from "./engine/journal.js";
import { AGENT_KINDS, KEEPER_KINDS, type Wiring } from "./engine/calls.js";
import type { LocalAccount } from "viem";

export interface EngineOptions {
  readonly signer: LocalAccount;
  readonly wiring: Omit<Wiring, "chainId" | "agent">;
  readonly journalPath: string;
  readonly owner: string;
  /** The key approvals are signed with; without it any caller with the token could approve (tests only). */
  readonly approvalKey?: Uint8Array;
}

export interface GatewayOptions {
  /** Where the pool index is kept between runs. */
  readonly indexPath: string;
  /** Whether to build HSKSwap's router for second opinions (it loads ethers v5 and the SDK). */
  readonly withSor: boolean;
  /** Whether `start` brings the pool index up to date (a full first scan takes minutes). Default true. */
  readonly discoverOnStart?: boolean;
  /** The agent's transaction engine: its key, the vault and book it may call, and where its journal lives. */
  readonly engine?: EngineOptions;
  /** The keeper's engine: its own key and journal, and the feed it writes (calls.ts KEEPER_KINDS). */
  readonly keeper?: EngineOptions;
}

export class Gateway {
  readonly client: ChainClient;
  private readiness: Readiness | null = null;
  private index: PoolIndex | null = null;
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly sor: QuoteDeps["sor"];
  private scanning: Promise<void> | null = null;
  private engineInstance: Engine | null = null;
  private keeperInstance: Engine | null = null;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly locks: string[] = [];

  private safetyCache: SafetyCache | null = null;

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
    const network = await verifyNetwork(this.client);
    const keeper = await this.keeperWiring();
    this.readiness =
      keeper === null
        ? network
        : { ...network, ready: network.ready && keeper.ok, checks: [...network.checks, keeper] };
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
  /**
   * The keeper's key is the one the feed names as its keeper, and the feed is the one the vault reads: otherwise
   * every write would revert, or write a feed nothing reads. Checked on chain before the keeper's engine starts.
   */
  private async keeperWiring(): Promise<Check | null> {
    const k = this.options.keeper;
    if (k === undefined) return null;
    const feed = k.wiring.feed;
    if (feed === undefined) return { name: "keeper", ok: false, detail: "the keeper has no feed configured" };
    try {
      const [keeper, reference] = await Promise.all([
        this.client.public.readContract({ address: feed, abi: referenceFeedAbi, functionName: "keeper" }),
        this.client.public.readContract({ address: k.wiring.vault, abi: mandateVaultAbi, functionName: "REFERENCE" }),
      ]);
      if (getAddress(keeper as Address) !== getAddress(k.signer.address)) {
        return { name: "keeper", ok: false, detail: `the feed's keeper is ${keeper as string}, not this key` };
      }
      if (getAddress(reference as Address) !== getAddress(feed)) {
        return { name: "keeper", ok: false, detail: `the vault reads the feed ${reference as string}, not ${feed}` };
      }
      return { name: "keeper", ok: true, detail: "the key is the feed's keeper, and the vault reads that feed" };
    } catch (error) {
      return { name: "keeper", ok: false, detail: `the keeper's wiring could not be read: ${String(error)}` };
    }
  }

  /** The keeper's engine, when a keeper key is configured. */
  keeperEngine(): Engine | null {
    return this.keeperInstance;
  }

  /** Start both engines that are configured: the agent's and the keeper's, each with its own key and journal. */
  private startEngine(): void {
    const a = this.options.engine;
    if (a !== undefined) this.engineInstance = this.startOne(a, AGENT_KINDS);
    const k = this.options.keeper;
    if (k !== undefined) this.keeperInstance = this.startOne(k, KEEPER_KINDS);
  }

  /** One engine's loop: one pass a block. Each pass's failure is recorded by the engine, never thrown here. */
  private startOne(e: EngineOptions, kinds: ReadonlySet<string>): Engine {
    const lock = takeKeyLock(this.net.chainId, e.signer.address);
    this.locks.push(lock);
    const renew = setInterval(() => renewKeyLock(lock), KEY_LOCK_RENEW_MS);
    renew.unref();
    this.timers.push(renew);
    const journal = new Journal(e.journalPath, `${this.net.chainId}:${e.signer.address}`, e.owner);
    const engine = new Engine({
      client: this.client,
      journal,
      wiring: {
        chainId: this.net.chainId,
        agent: e.signer.address,
        vault: e.wiring.vault,
        book: e.wiring.book,
        ...(e.wiring.feed === undefined ? {} : { feed: e.wiring.feed }),
        ...(e.wiring.arb === undefined ? {} : { arb: e.wiring.arb }),
      },
      signer: e.signer,
      kinds,
      ...(e.approvalKey === undefined ? {} : { approvalKey: e.approvalKey }),
    });
    let running = false;
    const timer = setInterval(
      () => {
        if (running) return;
        running = true;
        engine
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
    timer.unref();
    this.timers.push(timer);
    return engine;
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    // a clean stop gives the keys' leases up, so the next process can send at once
    for (const e of [this.engineInstance, this.keeperInstance]) {
      try {
        e?.release();
      } catch {
        // the journal already closed or unreadable: the lease then simply expires
      }
    }
    this.engineInstance?.journal.close();
    this.keeperInstance?.journal.close();
    for (const lock of this.locks) releaseKeyLock(lock);
  }

  /**
   * The startup checks, and each engine's key lease as it is now: a gateway started while its predecessor's lease is
   * still live is not ready until that lease expires, and says until when.
   */
  ready(): Readiness | null {
    const r = this.readiness;
    if (r === null) return null;
    const leases = (
      [
        ["agent", this.engineInstance],
        ["keeper", this.keeperInstance],
      ] as const
    ).flatMap(([name, e]) => (e === null || e === undefined ? [] : [leaseCheck(name, e.lease())]));
    if (leases.length === 0) return r;
    return { ...r, ready: r.ready && leases.every((c) => c.ok), checks: [...r.checks, ...leases] };
  }

  /** The token safety verdicts (PRD P11), kept per pool. */
  safety(): SafetyCache {
    // one vector trades as the vault the agent's engine serves, when there is one
    const vault = this.options.engine?.wiring.vault ?? this.options.keeper?.wiring.vault;
    this.safetyCache ??= new SafetyCache(this.net, this.client, vault);
    return this.safetyCache;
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

/** The engine renews its key lock this often; a lock not renewed for `KEY_LOCK_TTL_MS` has no live holder. */
export const KEY_LOCK_RENEW_MS = 5_000;
export const KEY_LOCK_TTL_MS = 30_000;

/**
 * One engine per key on this machine, whatever journal file it was given: a lock file named by chain and key, holding
 * the process id, which the holder renews (its modification time) every `KEY_LOCK_RENEW_MS`. A lock is taken over when
 * its process is gone or when it has not been renewed for `KEY_LOCK_TTL_MS`: a process killed without a clean stop
 * leaves its file behind, and the system may give its id to another program, so the id alone never keeps a lock.
 */
export function takeKeyLock(
  chainId: number,
  agent: string,
  opts: { readonly dir?: string; readonly ttlMs?: number; readonly now?: () => number } = {},
): string {
  const path = join(opts.dir ?? tmpdir(), `daruma-engine-${chainId}-${agent.toLowerCase()}.lock`);
  const now = opts.now ?? Date.now;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8"));
      const fresh = now() - statSync(path).mtimeMs <= (opts.ttlMs ?? KEY_LOCK_TTL_MS);
      if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && alive(holder) && fresh) {
        throw new Error(`LEASE_NOT_HELD: process ${holder} already runs the engine for this key`);
      }
      rmSync(path, { force: true });
    }
  }
  throw new Error("LEASE_NOT_HELD: the engine lock could not be taken");
}

/** Renew a lock this process holds; false when it no longer holds it. */
export function renewKeyLock(path: string): boolean {
  try {
    if (Number(readFileSync(path, "utf8")) !== process.pid) return false;
    const t = new Date();
    utimesSync(path, t, t);
    return true;
  } catch {
    return false;
  }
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

/** One engine's key lease as a readiness check, with the time another process holds it until. */
export function leaseCheck(
  name: "agent" | "keeper",
  lease: { readonly held: boolean; readonly expiresAt: number | null },
): Check {
  if (lease.held) return { name: `lease:${name}`, ok: true, detail: `this process holds the ${name} key's lease` };
  const until = lease.expiresAt === null ? "a moment" : new Date(lease.expiresAt).toISOString();
  return {
    name: `lease:${name}`,
    ok: false,
    detail: `another process holds the ${name} key's lease until ${until}; this gateway sends once it expires`,
  };
}
