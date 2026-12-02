/**
 * The live service: one per server process. It watches HSK Chain for new blocks, reads the vault's card at each one
 * (all reads pinned to that block, batched through Multicall3), and publishes it on the event bus, so every open page
 * updates within one block and a page that reconnects catches up from its last sequence number.
 */
import "server-only";
import { configFromEnv, type LiveConfig } from "./config";
export { configFromEnv, type LiveConfig };
import { createPublicClient, defineChain, http, type PublicClient } from "viem";
import { buildCard, type LiveCard } from "../lib/card";
import { EventBus } from "./bus";
import { warmDesk } from "./desk";
import { warmLimits } from "./limits";
import { warmProof } from "./proof";
import { readCardFacts } from "./read";
import { busyUntil, RpcBusyError } from "./rpcBusy";

export { busyUntil, RpcBusyError } from "./rpcBusy";

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
/**
 * HSK Chain makes a block every 2 s (research/hsk/HSK_FACTS.md). The card is read once just after each block is due,
 * then every half second until it arrives: about one request a block, and a page sees a block within half a second of
 * it (Z7b; it used to ask for the head every second and read the card in nine requests).
 */
const AFTER_NEW_BLOCK_MS = 2_000;
const UNTIL_NEW_BLOCK_MS = 500;

/** When no `Retry-After` is given, and the longest wait believed: the public RPC has said 300 s (above). */
const DEFAULT_WAIT_S = 10;
const LONGEST_WAIT_S = 300;
const pausedUntil = new Map<string, number>();

/**
 * The steady pace for a remote RPC (F13). Testnet's public RPC answers one request at a time at up to 8 a second but bans
 * an address after a burst of parallel calls (HSK_FACTS, 2026-12-01); a cold server used to send 360 to 420 reads in
 * its first minute, all at once. The site runs on its own host, apart from the operator stack, so it takes 6 a second
 * with bursts of 6: inside the measured 8, and enough for a decision page's first reads to arrive within seconds (2 a
 * second left it showing "still reading" on testnet, found checking E3b). A read that would wait longer than
 * `LONGEST_QUEUE_MS` for its turn fails as busy instead, so a page never hangs on the queue. A node on this machine (a
 * fork, a test chain) is not paced.
 */
export const APP_PACE = Object.freeze(paceFromEnv(process.env));

/**
 * The pace from `DARUMA_RPC_PER_SECOND` and `DARUMA_RPC_BURST` (the same knobs the gateway and the core have), 6 and 6
 * when unset. A site that shares its address with the operator stack (the agent and the gateway read the same public RPC
 * from it) sets less, so the three together stay inside the RPC's limit; found 2026-12-02, when the site's cold start on
 * top of a running agent had this address banned twice. A value that is not a positive number is refused, not guessed.
 */
export function paceFromEnv(env: Readonly<Record<string, string | undefined>>): { perSecond: number; burst: number } {
  const read = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, not "${raw}"`);
    return n;
  };
  const perSecond = read("DARUMA_RPC_PER_SECOND", 6);
  return { perSecond, burst: Math.max(1, Math.floor(read("DARUMA_RPC_BURST", Math.min(6, perSecond)))) };
}
const LONGEST_QUEUE_MS = 8_000;
const paces = new Map<string, { tokens: number; at: number }>();

function local(origin: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin);
}

/** Take a turn at `origin`'s pace: how long to wait before sending, or `null` when the queue is too long to join. */
function turn(origin: string, now: number): number | null {
  const p = paces.get(origin) ?? { tokens: APP_PACE.burst, at: now };
  const tokens = Math.min(APP_PACE.burst, p.tokens + ((now - p.at) / 1000) * APP_PACE.perSecond);
  const wait = tokens >= 1 ? 0 : ((1 - tokens) / APP_PACE.perSecond) * 1000;
  if (wait > LONGEST_QUEUE_MS) return null;
  paces.set(origin, { tokens: tokens - 1, at: now });
  return wait;
}

/**
 * The server's reads, one gate per RPC (Z7b). A 429 pauses every read to that RPC for as long as it asks; while paused,
 * a read fails at once with `RpcBusyError` and nothing is sent, so the server never adds to a limit it has hit. The
 * screens then show their last good reading with its age and say when the next read will be tried.
 */
/** A host whose chain reads go through the origin (`ops/origin`) proves itself to it with `DARUMA_ORIGIN_SECRET`. The
 *  header goes to the RPC URL only, which is the origin there, never a public node. */
function withOrigin(init?: RequestInit): RequestInit | undefined {
  const secret = process.env.DARUMA_ORIGIN_SECRET;
  if (secret === undefined || secret === "") return init;
  const headers = new Headers(init?.headers);
  headers.set("x-daruma-origin", secret);
  return { ...init, headers };
}

export const pacedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const key = new globalThis.URL(url).origin;
  const until = pausedUntil.get(key) ?? 0;
  if (Date.now() < until) throw new RpcBusyError(until);
  if (!local(key)) {
    const wait = turn(key, Date.now());
    if (wait === null) throw new RpcBusyError(Date.now() + LONGEST_QUEUE_MS);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  const res = await fetch(input, withOrigin(init));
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
  paces.clear();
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
