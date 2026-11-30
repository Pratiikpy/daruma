/**
 * How a screen reads the chain (PRODUCT 9; found necessary in Y6b, where the public RPC answers bursts with a
 * five-minute `Retry-After`): one read per vault at a time, shared by every page that asks meanwhile; a read made at the
 * chain's current head block reused as it is, so no page is shown a block older than the latest; a deadline, after
 * which the page shows the last reading, labelled, instead of waiting; and a warm-up at server start.
 *
 * The caches live on `globalThis`, as the live service does, because Next.js may load a module once per route.
 */
import "server-only";
import type { Address, PublicClient } from "viem";
import { busyUntil } from "./rpcBusy";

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
  readonly inFlight: Map<string, Promise<T>>;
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
  const slots: Slots<T> = (g[key] ??= { lastGood: new Map(), inFlight: new Map() });

  async function shared(client: PublicClient, vault: Address): Promise<T> {
    const last = slots.lastGood.get(vault);
    if (last !== undefined) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (head <= last.block) return last;
    }
    let p = slots.inFlight.get(vault);
    if (p === undefined) {
      p = readFacts(client, vault)
        .then((f) => {
          slots.lastGood.set(vault, f);
          return f;
        })
        .finally(() => slots.inFlight.delete(vault));
      slots.inFlight.set(vault, p);
    }
    return p;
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
    },
    reset() {
      slots.lastGood.clear();
      slots.inFlight.clear();
    },
  };
}
