/**
 * How a screen reads the chain (PRODUCT 9; found necessary in Y6b, where the public RPC answers bursts with a
 * five-minute `Retry-After`): one read per vault at a time, shared by every page that asks meanwhile; a read made at the
 * chain's current head block reused as it is; a reading under 30 s old served at once, the same freshness the page's
 * live card, strip and panels use (`lib/fresh`), and kept under that age by the server while it runs (F4: the pages
 * waited up to 2.1 s for a fresh read of the chain on every visit, which put a phone's first paint past 2 s); a
 * deadline, after which the page shows the last reading, labelled, instead of waiting; and a warm-up at server start.
 *
 * The caches live on `globalThis`, as the live service does, because Next.js may load a module once per route.
 */
import "server-only";
import type { Address, PublicClient } from "viem";
import { busyUntil } from "./rpcBusy";
import { STALE_AFTER_S } from "../lib/fresh";

/** A reading this young is served as it is, with no request to the chain: the freshness every screen shows. */
export const SERVE_FRESH_MS = STALE_AFTER_S * 1_000;
/**
 * While the server runs, each warmed vault is read again this often, so its reading stays under `SERVE_FRESH_MS` with
 * room for a read to finish. Measured through the counting proxy, idle: 0.46 requests a second without keep-warm, 1.84
 * with it every 15 s (about 7 requests a read, three readers); every 25 s is the slowest that still keeps readings fresh.
 */
export const KEEP_WARM_MS = 25_000;

export type Reading<T> =
  | { readonly ok: true; readonly facts: T }
  | {
      readonly ok: false;
      readonly error: string;
      readonly last: T | null;
      /** While HSK Chain's RPC has asked the server to wait: when the next read may be made (ms). */
      readonly busyUntil: number | null;
      /** The read is still on its way: the deadline passed before HSK Chain answered, not because it refused. */
      readonly pending: boolean;
    };

interface Slots<T> {
  readonly lastGood: Map<string, T>;
  /** When each last good reading was made (ms). */
  readonly readAt: Map<string, number>;
  readonly inFlight: Map<string, Promise<T>>;
  /** The vaults kept warm, and until when the RPC has asked the keep-warm reads to wait (ms). */
  readonly kept: Map<string, { timer: ReturnType<typeof setInterval>; busyTill: number }>;
}

export interface CachedReader<T> {
  read(client: PublicClient, vault: Address, deadlineMs?: number): Promise<Reading<T>>;
  warm(client: PublicClient, vault: Address): void;
  /** For tests: forget everything read. */
  reset(): void;
}

/**
 * `name` keys the cache on `globalThis`; `coldMs` bounds the first read (nothing to show meanwhile) and `warmMs` a later
 * one (the last reading can be shown).
 */
export function cachedReader<T extends { readonly block: bigint }>(
  name: string,
  readFacts: (client: PublicClient, vault: Address) => Promise<T>,
  coldMs: number,
  warmMs: number,
): CachedReader<T> {
  const g = globalThis as unknown as Record<string, Slots<T> | undefined>;
  const key = `__daruma_${name}`;
  const slots: Slots<T> = (g[key] ??= { lastGood: new Map(), readAt: new Map(), inFlight: new Map(), kept: new Map() });

  /** One read per vault at a time: a caller arriving meanwhile shares it. */
  function readNow(client: PublicClient, vault: Address): Promise<T> {
    let p = slots.inFlight.get(vault);
    if (p === undefined) {
      p = readFacts(client, vault)
        .then((f) => {
          slots.lastGood.set(vault, f);
          slots.readAt.set(vault, Date.now());
          return f;
        })
        .finally(() => slots.inFlight.delete(vault));
      slots.inFlight.set(vault, p);
    }
    return p;
  }

  async function shared(client: PublicClient, vault: Address): Promise<T> {
    const last = slots.lastGood.get(vault);
    if (last !== undefined) {
      if (Date.now() - (slots.readAt.get(vault) ?? 0) <= SERVE_FRESH_MS) return last;
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (head <= last.block) return last;
    }
    return readNow(client, vault);
  }

  function keepWarm(client: PublicClient, vault: Address): void {
    if (slots.kept.has(vault)) return;
    const state = {
      busyTill: 0,
      timer: setInterval(() => {
        if (Date.now() < state.busyTill || slots.inFlight.has(vault)) return;
        readNow(client, vault).catch((e: unknown) => {
          // the RPC asked us to wait: the keep-warm reads pause until it allows them; any other failure is tried again
          // at the next interval, and the pages fall back to their deadline meanwhile
          state.busyTill = busyUntil(e) ?? 0;
        });
      }, KEEP_WARM_MS),
    };
    // a server shutting down is not held open by its keep-warm reads
    (state.timer as { unref?: () => void }).unref?.();
    slots.kept.set(vault, state);
  }

  return {
    async read(client, vault, deadlineMs = slots.lastGood.has(vault) ? warmMs : coldMs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`HSK Chain did not answer within ${deadlineMs / 1_000} s`)),
          deadlineMs,
        );
      });
      try {
        return { ok: true, facts: await Promise.race([shared(client, vault), late]) };
      } catch (e) {
        const until = busyUntil(e);
        const error = until !== null ? "RPC_BUSY" : ((e as Error).message.split("\n")[0] ?? "unknown");
        const pending = until === null && slots.inFlight.has(vault);
        return { ok: false, error, last: slots.lastGood.get(vault) ?? null, busyUntil: until, pending };
      } finally {
        clearTimeout(timer);
      }
    },
    warm(client, vault) {
      void shared(client, vault).catch(() => undefined);
      keepWarm(client, vault);
    },
    reset() {
      for (const k of slots.kept.values()) clearInterval(k.timer);
      slots.kept.clear();
      slots.lastGood.clear();
      slots.readAt.clear();
      slots.inFlight.clear();
    },
  };
}
