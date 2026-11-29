/**
 * The browser's JSON-RPC client for verification (PRD V5a): calls go out as batches, one request at a time with a gap
 * between, so a whole verification is a handful of requests. A refusal is waited out where it can be read, and backed
 * off where it cannot, with every wait reported so the screen can show it:
 *
 * - HTTP 429 with a readable `Retry-After` (the RPC sent CORS headers and exposed the header): wait exactly that long.
 * - HTTP 429 whose `Retry-After` this browser cannot read (not exposed to another origin): back off as below.
 * - A request the browser cannot read at all (`TypeError`: the public RPC's 429 carries no CORS header, as leash's
 *   pages met it, or the network is down): back off 5, 10, 20, 40, then 60 s at most.
 * - Any other HTTP error, or a JSON-RPC error: fail with the RPC's own words.
 *
 * `abort()` ends a wait at once (the visitor chose another RPC). Time and fetch are injected so tests run instantly.
 */

export interface Call {
  readonly method: string;
  readonly params: readonly unknown[];
}

export type Wait =
  | { readonly kind: "retry-after"; readonly seconds: number; readonly attempt: number }
  /** HTTP 429 the browser can read, but not its `Retry-After` (a header another origin must expose to be read). */
  | { readonly kind: "refused"; readonly seconds: number; readonly attempt: number }
  | { readonly kind: "unreadable"; readonly seconds: number; readonly attempt: number };

/** One call's answer: its result, or its error with the revert data an `eth_call` returns. */
export type Settled =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly message: string; readonly data: string | null };

export interface Progress {
  readonly requests: number;
  readonly waits: number;
}

export interface RpcDeps {
  readonly fetch: (
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
  ) => Promise<Response>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class RpcFailed extends Error {}
export class Aborted extends Error {}

/** The most calls one batch carries, and the least time between two requests. */
export const BATCH = 8;
export const GAP_MS = 250;
/** Backing off from a refusal the browser cannot read: from 5 s, doubling, at most 60 s, at most this many times. */
export const BACKOFF_S = [5, 10, 20, 40, 60, 60] as const;
/** A `Retry-After` longer than this is still honoured, but the visitor is told it is long. */
export const LONG_WAIT_S = 60;

const sleepReal = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Aborted("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Aborted("aborted"));
    });
  });

export class PacedRpc {
  private readonly controller = new AbortController();
  private last = 0;
  private id = 1;
  readonly progress: { requests: number; waits: number } = { requests: 0, waits: 0 };

  constructor(
    readonly url: string,
    /** "post": a JSON-RPC endpoint; "get": Daruma's relay, which takes the batch in its query string. */
    private readonly mode: "post" | "get",
    private readonly onWait: (w: Wait | null) => void,
    private readonly deps: RpcDeps = {
      fetch: (u, i) => fetch(u, i),
      sleep: sleepReal,
    },
    private readonly now: () => number = () => Date.now(),
  ) {}

  abort(): void {
    this.controller.abort();
  }

  /** Every call answered, in order; the calls are sent in batches of at most `BATCH`. A call's error throws. */
  async all(calls: readonly Call[]): Promise<unknown[]> {
    return (await this.settle(calls)).map((r, i) => {
      if (r.ok) return r.result;
      throw new RpcFailed(`${calls[i]?.method ?? "call"}: ${r.message}`);
    });
  }

  /** Every call answered, in order, each with its result or its error (an `eth_call`'s revert data included). */
  async settle(calls: readonly Call[]): Promise<Settled[]> {
    const out: Settled[] = [];
    for (let i = 0; i < calls.length; i += BATCH) out.push(...(await this.batch(calls.slice(i, i + BATCH))));
    return out;
  }

  private async batch(calls: readonly Call[]): Promise<Settled[]> {
    const body = calls.map((c) => ({ jsonrpc: "2.0", id: this.id++, method: c.method, params: c.params }));
    for (let attempt = 0; ; attempt++) {
      const since = this.now() - this.last;
      if (since < GAP_MS) await this.deps.sleep(GAP_MS - since, this.controller.signal);
      this.last = this.now();
      this.progress.requests += 1;
      let res: Response;
      try {
        res =
          this.mode === "post"
            ? await this.deps.fetch(this.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              })
            : await this.deps.fetch(`${this.url}?b=${encodeURIComponent(JSON.stringify(body))}`, { method: "GET" });
      } catch (e) {
        if (this.controller.signal.aborted) throw new Aborted("aborted");
        // the browser could not read the answer: a refusal without CORS headers, or no network
        const seconds = BACKOFF_S[attempt];
        if (seconds === undefined)
          throw new RpcFailed(`the RPC could not be reached after ${attempt} tries (${(e as Error).message})`);
        await this.wait({ kind: "unreadable", seconds, attempt: attempt + 1 });
        continue;
      }
      if (res.status === 429) {
        if (attempt >= BACKOFF_S.length) throw new RpcFailed("the RPC kept refusing (HTTP 429)");
        const header = Number(res.headers.get("retry-after"));
        await this.wait(
          Number.isFinite(header) && header > 0
            ? { kind: "retry-after", seconds: Math.ceil(header), attempt: attempt + 1 }
            : { kind: "refused", seconds: BACKOFF_S[attempt] ?? 60, attempt: attempt + 1 },
        );
        continue;
      }
      if (!res.ok) throw new RpcFailed(`the RPC answered HTTP ${res.status}`);
      const json = (await res.json()) as unknown;
      const list = Array.isArray(json) ? json : [json];
      const byId = new Map<number, { result?: unknown; error?: { message?: string; data?: unknown } }>();
      for (const r of list as { id: number; result?: unknown; error?: { message?: string; data?: unknown } }[])
        byId.set(r.id, r);
      return body.map((b): Settled => {
        const r = byId.get(b.id);
        if (r === undefined) throw new RpcFailed(`the RPC gave no answer to ${b.method}`);
        if (r.error !== undefined)
          return {
            ok: false,
            message: r.error.message ?? "error",
            data: typeof r.error.data === "string" ? r.error.data : null,
          };
        return { ok: true, result: r.result };
      });
    }
  }

  private async wait(w: Wait): Promise<void> {
    this.progress.waits += 1;
    this.onWait(w);
    try {
      await this.deps.sleep(w.seconds * 1_000, this.controller.signal);
    } finally {
      this.onWait(null);
    }
  }
}
