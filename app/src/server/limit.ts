/**
 * Rate limits for the app's routes that read the chain or reach the gateway. Each request costs public-RPC calls (the
 * testnet RPC answers 429 under load), so a flood from one caller must not spend everyone's allowance. A token bucket per
 * caller and one shared bucket for the whole process; a refused request costs nothing.
 *
 * The caller is the first `X-Forwarded-For` hop only when `DARUMA_TRUST_PROXY=1` says a proxy in front sets it;
 * otherwise callers cannot be told apart (a header the client writes itself proves nothing) and only the overall bucket
 * applies.
 */
import "server-only";

interface Bucket {
  tokens: number;
  at: number;
}

export interface Limit {
  /** Requests allowed in a burst. */
  readonly burst: number;
  /** Requests regained per second. */
  readonly perSecond: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly perCaller: Limit,
    private readonly overall: Limit,
    private readonly maxCallers = 10_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private take(key: string, l: Limit): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: l.burst, at: t };
    b.tokens = Math.min(l.burst, b.tokens + ((t - b.at) / 1000) * l.perSecond);
    b.at = t;
    this.buckets.delete(key);
    this.buckets.set(key, b); // most recently used last, so the oldest is dropped first when full
    if (this.buckets.size > this.maxCallers) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** Seconds to wait, or 0 when this request may go ahead. */
  check(caller: string | null): number {
    if (caller !== null && !this.take(`caller:${caller}`, this.perCaller))
      return Math.ceil(1 / this.perCaller.perSecond);
    if (!this.take("overall", this.overall)) return Math.ceil(1 / this.overall.perSecond);
    return 0;
  }
}

export function callerOf(req: Request, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (env.DARUMA_TRUST_PROXY !== "1") return null;
  const first = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
  return /^[0-9a-fA-F.:]{3,45}$/.test(first) ? first : null;
}

const g = globalThis as { __darumaLimiter?: RateLimiter };

/**
 * The process's limiter: 30 requests in a burst and one a second per caller (a page polls a relayed signature every two
 * seconds and the queued list every fifteen); 120 and 5 a second overall, under what one public RPC tolerates.
 */
export function limiter(): RateLimiter {
  g.__darumaLimiter ??= new RateLimiter({ burst: 30, perSecond: 1 }, { burst: 120, perSecond: 5 });
  return g.__darumaLimiter;
}

/** A 429 for a refused request, with the wait in `Retry-After`, or null when it may go ahead. */
export function limited(req: Request): Response | null {
  const wait = limiter().check(callerOf(req));
  if (wait === 0) return null;
  return new Response(
    JSON.stringify({ error: { code: "RATE_LIMITED", message: `too many requests; try again in ${wait} s` } }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(wait), "cache-control": "no-store" },
    },
  );
}
