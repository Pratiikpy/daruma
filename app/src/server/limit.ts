/**
 * Rate limits for the app's routes that read the chain or reach the gateway. Each request costs public-RPC calls (the
 * testnet RPC answers 429 under load), so a flood from one caller must not spend everyone's allowance. A token bucket per
 * caller and one shared bucket for the whole process; a refused request costs nothing.
 *
 * The caller is the last `X-Forwarded-For` hop only when `DARUMA_TRUST_PROXY=1` says one proxy in front appends it:
 * that hop is the address the proxy itself saw, while every hop before it is whatever the client wrote. Without a
 * trusted proxy callers cannot be told apart and only the overall bucket applies.
 *
 * Two classes of route have separate overall buckets, so a flood of questions cannot lock the owner out of relaying a
 * signed change: "read" (questions, proposals, queued changes) and "relay" (a signed change and its status). The
 * chain relay (`/api/rpc`) has a third, "chain", charged one token for each call in its batch, so a visitor's batches
 * can neither starve the app's own pages nor spend more of the RPC's allowance than one call each.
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

  private take(key: string, l: Limit, cost = 1): boolean {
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
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /** Seconds to wait, or 0 when this request may go ahead. */
  check(caller: string | null, cls = "read", cost = 1): number {
    if (caller !== null && !this.take(`caller:${cls}:${caller}`, this.perCaller, cost))
      return Math.ceil(cost / this.perCaller.perSecond);
    if (!this.take(`overall:${cls}`, this.overall, cost)) return Math.ceil(cost / this.overall.perSecond);
    return 0;
  }
}

export function callerOf(req: Request, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (env.DARUMA_TRUST_PROXY !== "1") return null;
  const last = (req.headers.get("x-forwarded-for") ?? "").split(",").at(-1)?.trim() ?? "";
  return /^[0-9a-fA-F.:]{3,45}$/.test(last) ? last : null;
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
// "status" is a relayed change's progress, apart from "relay": a stranger polling made-up ids cannot use up the bucket
// an owner needs to relay a signed change (F7 security review)
export function limited(req: Request, cls: "read" | "relay" | "status" | "chain" = "read", cost = 1): Response | null {
  const wait = limiter().check(callerOf(req), cls, cost);
  if (wait === 0) return null;
  return new Response(
    JSON.stringify({ error: { code: "RATE_LIMITED", message: `too many requests; try again in ${wait} s` } }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(wait), "cache-control": "no-store" },
    },
  );
}
