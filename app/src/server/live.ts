/**
 * The live service: one per server process. It watches HSK Chain for new blocks, reads the vault's card at each one
 * (all reads pinned to that block, batched through Multicall3), and publishes it on the event bus, so every open page
 * updates within one block and a page that reconnects catches up from its last sequence number.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, defineChain, getAddress, http, type Address, type PublicClient } from "viem";
import { buildCard, type LiveCard } from "../lib/card";
import { EventBus } from "./bus";
import { warmDesk } from "./desk";
import { warmLimits } from "./limits";
import { warmProof } from "./proof";
import { readCardFacts } from "./read";
import { busyUntil, RpcBusyError } from "./rpcBusy";

export { busyUntil, RpcBusyError } from "./rpcBusy";

const RPC: Readonly<Record<number, string>> = { 133: "https://testnet.hsk.xyz", 177: "https://mainnet.hsk.xyz" };
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
/**
 * HSK Chain makes a block every 2 s (research/hsk/HSK_FACTS.md). The card is read once just after each block is due,
 * then every half second until it arrives: about one request a block, and a page sees a block within half a second of
 * it (Z7b; it used to ask for the head every second and read the card in nine requests).
 */
const AFTER_NEW_BLOCK_MS = 2_000;
const UNTIL_NEW_BLOCK_MS = 500;

export interface LiveConfig {
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly vault: Address;
  /** The vault's ArbExecutor (`DARUMA_ARB`, or the deployment file's `contracts.arb`); null when none is deployed. */
  readonly arb: Address | null;
}

/** From the environment, or the deployment file of the chain named there. */
export function configFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): LiveConfig {
  const chainId = Number(env.DARUMA_CHAIN_ID ?? "133");
  const rpcUrl = env.DARUMA_RPC_URL ?? RPC[chainId];
  if (!rpcUrl) throw new Error(`no RPC known for chain ${chainId}: set DARUMA_RPC_URL`);
  let vault = env.DARUMA_VAULT;
  let arb = env.DARUMA_ARB;
  if (!vault) {
    const file = join(process.cwd(), "..", "deployments", `${chainId}.json`);
    const contracts = (JSON.parse(readFileSync(file, "utf8")) as { contracts: { vault: string; arb?: string } })
      .contracts;
    vault = contracts.vault;
    arb ??= contracts.arb;
  }
  return { chainId, rpcUrl, vault: getAddress(vault), arb: arb ? getAddress(arb) : null };
}

/**
 * The public RPC answers a burst with 429 and `Retry-After: 300` (measured 2026-11-29: 19 of 150 parallel calls), and
 * viem waits as long as the header says: a page would hang for five minutes. The wait is capped, so a retry comes
 * within seconds and a page that still cannot read shows its last reading within its deadline instead.
 */
export const MAX_RETRY_AFTER_S = 4;

export const cappedFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const after = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
  if (res.status !== 429 || Number.isNaN(after) || after <= MAX_RETRY_AFTER_S) return res;
  const headers = new Headers(res.headers);
  headers.set("retry-after", String(MAX_RETRY_AFTER_S));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

/** When no `Retry-After` is given, and the longest wait believed: the public RPC has said 300 s (above). */
const DEFAULT_WAIT_S = 10;
const LONGEST_WAIT_S = 300;
const pausedUntil = new Map<string, number>();

/**
 * The server's reads, one gate per RPC (Z7b). A 429 pauses every read to that RPC for as long as it asks; while paused,
 * a read fails at once with `RpcBusyError` and nothing is sent, so the server never adds to a limit it has hit. The
 * screens then show their last good reading with its age and say when the next read will be tried.
 */
export const pacedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const key = new globalThis.URL(url).origin;
  const until = pausedUntil.get(key) ?? 0;
  if (Date.now() < until) throw new RpcBusyError(until);
  const res = await fetch(input, init);
  if (res.status !== 429) return res;
  const said = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
  const wait = Number.isNaN(said) || said <= 0 ? DEFAULT_WAIT_S : Math.min(said, LONGEST_WAIT_S);
  const next = Date.now() + wait * 1_000;
  pausedUntil.set(key, next);
  throw new RpcBusyError(next);
};

/** For tests: forget every pause. */
export function resetRpcPauses(): void {
  pausedUntil.clear();
}

export function clientFor(c: LiveConfig): PublicClient {
  const chain = defineChain({
    id: c.chainId,
    name: `HSK Chain ${c.chainId}`,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [c.rpcUrl] } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });
  return createPublicClient({
    chain,
    batch: { multicall: { wait: 16 } },
    // two quick retries for a dropped connection; a 429 is never retried here (`pacedFetch` holds the pause)
    transport: http(c.rpcUrl, { retryCount: 2, retryDelay: 250, timeout: 15_000, fetchFn: pacedFetch }),
  }) as PublicClient;
}

export class Live {
  readonly bus = new EventBus();
  private last: bigint = -1n;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  card: LiveCard | undefined;
  error: string | undefined;
  /** While the RPC has asked the server to wait: when the next read will be tried (ms). */
  busyUntil: number | null = null;

  constructor(
    readonly config: LiveConfig,
    readonly client: PublicClient = clientFor(config),
  ) {}

  /** Read the card at the head, in one request, and publish it if the block is new. Exposed for tests. */
  async tick(): Promise<LiveCard | undefined> {
    const facts = await readCardFacts(this.client, this.config.vault);
    this.busyUntil = null;
    if (facts.block === this.last) return this.card;
    const card = buildCard(facts);
    this.last = facts.block;
    this.card = card;
    this.error = undefined;
    this.bus.publish("card", card);
    return card;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async (): Promise<void> => {
      let wait = UNTIL_NEW_BLOCK_MS;
      try {
        const before = this.last;
        await this.tick();
        if (this.last !== before) wait = AFTER_NEW_BLOCK_MS;
      } catch (e) {
        const until = busyUntil(e);
        const message = until !== null ? "RPC_BUSY" : e instanceof Error ? e.message.split("\n")[0] : String(e);
        if (message !== this.error || until !== this.busyUntil)
          this.bus.publish("card.error", { message, lastGood: this.card?.block ?? null, busyUntil: until });
        this.error = message;
        this.busyUntil = until;
        // while the RPC asks to wait, the next read is the first moment it allows
        if (until !== null) wait = Math.max(UNTIL_NEW_BLOCK_MS, until - Date.now());
      }
      if (this.running) this.timer = setTimeout(() => void loop(), wait);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}

/** The process's one live service, kept across module reloads in development. */
/** The live service if this process has started one, without starting it (a refusal must not reach the chain). */
export function liveIfStarted(): Live | null {
  return (globalThis as unknown as { __darumaLive?: Live }).__darumaLive ?? null;
}

export function live(): Live {
  const g = globalThis as unknown as { __darumaLive?: Live };
  if (!g.__darumaLive) {
    g.__darumaLive = new Live(configFromEnv());
    g.__darumaLive.start();
    // the Limits screen's history scan is the slowest read; it starts with the server, not with the first visitor
    warmLimits(g.__darumaLive.client, g.__darumaLive.config.vault);
    warmDesk(g.__darumaLive.client, g.__darumaLive.config.vault);
    warmProof(g.__darumaLive.client, g.__darumaLive.config.vault);
  }
  return g.__darumaLive;
}
