// The one door to the RPC. HSK Chain has a single public endpoint that rate-limits with HTTP 429 (E1 probe P7 and the
// B3 fork runs), so every request passes a token bucket and is retried, with backoff and jitter, only when the
// endpoint was busy or unreachable. A JSON-RPC error inside a 200 answer (a revert, a bad parameter) is an answer and
// is never retried: retrying it would only repeat it.

export interface RetryPolicy {
  /** Attempts in all, the first included. */
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** One request's time limit. */
  readonly timeoutMs: number;
}

export interface Budget {
  /** Requests a second the bucket refills at. */
  readonly perSecond: number;
  /** Requests that may go at once after a quiet spell. */
  readonly burst: number;
}

export const DEFAULT_RETRY: RetryPolicy = Object.freeze({
  attempts: 6,
  baseDelayMs: 250,
  maxDelayMs: 8_000,
  timeoutMs: 15_000,
});

export const DEFAULT_BUDGET: Budget = Object.freeze({ perSecond: 15, burst: 30 });

export type Sleep = (ms: number) => Promise<void>;
export type Clock = () => number;

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A token bucket. `take` waits until a token is free. */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly budget: Budget,
    private readonly now: Clock = Date.now,
    private readonly sleep: Sleep = realSleep,
  ) {
    if (budget.perSecond <= 0 || budget.burst < 1)
      throw new Error("a budget needs a positive rate and a burst of at least 1");
    this.tokens = budget.burst;
    this.last = now();
  }

  async take(): Promise<void> {
    for (;;) {
      const t = this.now();
      this.tokens = Math.min(this.budget.burst, this.tokens + ((t - this.last) / 1000) * this.budget.perSecond);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil(((1 - this.tokens) / this.budget.perSecond) * 1000));
    }
  }
}

/** Why an attempt failed, and whether trying again can help. */
export type AttemptOutcome =
  | { readonly kind: "ok"; readonly response: Response }
  | { readonly kind: "retry"; readonly reason: string; readonly afterMs?: number }
  | { readonly kind: "final"; readonly response: Response };

/** HTTP statuses that mean "busy or broken in passing": try again. Anything else is the endpoint's answer. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function classify(response: Response): AttemptOutcome {
  if (response.ok) return { kind: "ok", response };
  if (RETRYABLE_STATUS.has(response.status)) {
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    return retryAfter === undefined
      ? { kind: "retry", reason: `HTTP ${response.status}` }
      : { kind: "retry", reason: `HTTP ${response.status}`, afterMs: retryAfter };
  }
  return { kind: "final", response };
}

/** `Retry-After` in seconds or as an HTTP date, in milliseconds from now; undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Full-jitter exponential backoff: a random wait up to `base * 2^attempt`, capped. */
export function backoffMs(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

export interface RpcFetchOptions {
  readonly retry?: RetryPolicy;
  readonly bucket?: TokenBucket;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: Sleep;
  readonly random?: () => number;
  /** Called on each retry, for the structured log. */
  readonly onRetry?: (info: { attempt: number; reason: string; waitMs: number }) => void;
}

/**
 * A `fetch` for viem's HTTP transport: budgeted, retried on busy or unreachable endpoints only, each attempt with its
 * own time limit. Gives up with the last reason after the policy's attempts.
 */
export function createRpcFetch(options: RpcFetchOptions = {}): typeof fetch {
  const retry = options.retry ?? DEFAULT_RETRY;
  const bucket = options.bucket ?? new TokenBucket(DEFAULT_BUDGET);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? realSleep;
  const random = options.random ?? Math.random;

  const rpcFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    let lastReason = "no attempt made";
    for (let attempt = 0; attempt < retry.attempts; attempt++) {
      await bucket.take();
      let outcome: AttemptOutcome;
      try {
        const signal = AbortSignal.timeout(retry.timeoutMs);
        const merged = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
        outcome = classify(await fetchImpl(input, { ...init, signal: merged }));
      } catch (error) {
        // a caller's own abort is final; a timeout or a network failure is passing
        if (init?.signal?.aborted) throw error;
        outcome = { kind: "retry", reason: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.kind !== "retry") return outcome.response;
      lastReason = outcome.reason;
      if (attempt + 1 === retry.attempts) break;
      const waitMs = Math.max(outcome.afterMs ?? 0, backoffMs(attempt, retry, random));
      options.onRetry?.({ attempt: attempt + 1, reason: outcome.reason, waitMs });
      await sleep(waitMs);
    }
    throw new Error(`RPC_UNAVAILABLE: gave up after ${retry.attempts} attempts (${lastReason})`);
  };
  return rpcFetch as typeof fetch;
}
