// The routes' rate limit: a burst per caller then a steady rate, one overall bucket for everyone, a caller known only
// through a trusted proxy, and a refused request answered 429 with Retry-After.
import { describe, expect, it } from "vitest";
import { callerOf, RateLimiter } from "../../src/server/limit";

describe("rate limits", () => {
  it("allows a burst, then one request per refill, per caller", () => {
    let t = 0;
    const l = new RateLimiter({ burst: 3, perSecond: 1 }, { burst: 100, perSecond: 100 }, 10, () => t);
    expect([l.check("a"), l.check("a"), l.check("a")]).toEqual([0, 0, 0]);
    expect(l.check("a")).toBe(1);
    expect(l.check("b")).toBe(0); // another caller has its own bucket
    t += 1000;
    expect(l.check("a")).toBe(0);
    expect(l.check("a")).toBe(1);
  });

  it("holds everyone to the overall bucket, callers known or not", () => {
    const l = new RateLimiter({ burst: 100, perSecond: 100 }, { burst: 2, perSecond: 1 }, 10, () => 0);
    expect([l.check("a"), l.check(null)]).toEqual([0, 0]);
    expect(l.check("b")).toBe(1);
  });

  it("keeps relaying apart from reading, so a flood of questions cannot block a signed change", () => {
    const l = new RateLimiter({ burst: 100, perSecond: 100 }, { burst: 2, perSecond: 1 }, 10, () => 0);
    expect([l.check(null), l.check(null), l.check(null)]).toEqual([0, 0, 1]);
    expect(l.check(null, "relay")).toBe(0);
  });

  it("keeps at most the configured number of callers, dropping the oldest", () => {
    const l = new RateLimiter({ burst: 1, perSecond: 0.001 }, { burst: 1000, perSecond: 1000 }, 2, () => 0);
    expect(l.check("a")).toBe(0);
    expect(l.check("a")).toBeGreaterThan(0);
    l.check("b");
    l.check("c"); // "a" is the oldest and is dropped
    expect(l.check("a")).toBe(0);
  });

  it("trusts X-Forwarded-For only behind a proxy that says so", () => {
    const req = new Request("http://x/", { headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" } });
    expect(callerOf(req, {})).toBeNull();
    // the last hop is the one the trusted proxy appended; the first is whatever the client wrote
    expect(callerOf(req, { DARUMA_TRUST_PROXY: "1" })).toBe("10.0.0.1");
    expect(
      callerOf(new Request("http://x/", { headers: { "x-forwarded-for": "<script>" } }), { DARUMA_TRUST_PROXY: "1" }),
    ).toBeNull();
  });

  it("charges the chain relay one token a call, in its own bucket", () => {
    const l = new RateLimiter({ burst: 100, perSecond: 100 }, { burst: 10, perSecond: 1 }, 10, () => 0);
    expect(l.check(null, "chain", 8)).toBe(0);
    expect(l.check(null, "chain", 8)).toBe(8);
    // the app's own reads keep their own allowance
    expect(l.check(null, "read")).toBe(0);
  });
});
