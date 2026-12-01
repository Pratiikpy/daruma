import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUDGET,
  LOCAL_BUDGET,
  TokenBucket,
  backoffMs,
  budgetFor,
  classify,
  createRpcFetch,
  parseRetryAfter,
  type RetryPolicy,
} from "../../src/chain/rpcFetch.js";

const fastPolicy: RetryPolicy = { attempts: 4, baseDelayMs: 10, maxDelayMs: 100, timeoutMs: 1_000 };
const noWait = async (): Promise<void> => {};
const openBucket = (): TokenBucket => new TokenBucket({ perSecond: 1_000_000, burst: 1_000_000 });

function scripted(responses: Array<Response | Error>): { fetchImpl: typeof fetch; calls: () => number } {
  let n = 0;
  const fetchImpl = (async () => {
    const next = responses[Math.min(n, responses.length - 1)];
    n++;
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { fetchImpl, calls: () => n };
}

const rpcOk = (): Response => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 });

describe("classify", () => {
  it("passes a 200 through, even one carrying a JSON-RPC error such as a revert", () => {
    const revert = new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }),
      {
        status: 200,
      },
    );
    expect(classify(revert).kind).toBe("ok");
  });

  it("retries 429 and the 5xx gateway statuses", () => {
    for (const status of [429, 500, 502, 503, 504]) expect(classify(new Response("", { status })).kind).toBe("retry");
  });

  it("does not retry a client error the endpoint means", () => {
    for (const status of [400, 401, 403, 404, 413]) expect(classify(new Response("", { status })).kind).toBe("final");
  });

  it("reads Retry-After", () => {
    const outcome = classify(new Response("", { status: 429, headers: { "retry-after": "2" } }));
    expect(outcome).toEqual({ kind: "retry", reason: "HTTP 429", afterMs: 2000 });
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores junk", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe("backoffMs", () => {
  it("grows exponentially, is capped, and never exceeds its ceiling", () => {
    expect(backoffMs(0, fastPolicy, () => 0.999)).toBe(9);
    expect(backoffMs(3, fastPolicy, () => 0.999)).toBe(79);
    expect(backoffMs(20, fastPolicy, () => 0.999)).toBe(99);
    expect(backoffMs(5, fastPolicy, () => 0)).toBe(0);
  });
});

describe("TokenBucket", () => {
  it("lets a burst through, then paces requests at the rate", async () => {
    let now = 0;
    const waits: number[] = [];
    const bucket = new TokenBucket(
      { perSecond: 10, burst: 2 },
      () => now,
      async (ms) => {
        waits.push(ms);
        now += ms;
      },
    );
    await bucket.take();
    await bucket.take();
    expect(waits).toEqual([]);
    await bucket.take();
    expect(waits).toEqual([100]);
  });

  it("refuses a budget that could never pass a request", () => {
    expect(() => new TokenBucket({ perSecond: 0, burst: 1 })).toThrow();
  });
});

describe("createRpcFetch", () => {
  it("retries 429s and network failures until an answer comes", async () => {
    const s = scripted([new Response("", { status: 429 }), new Error("ECONNRESET"), rpcOk()]);
    const retries: string[] = [];
    const f = createRpcFetch({
      retry: fastPolicy,
      bucket: openBucket(),
      fetchImpl: s.fetchImpl,
      sleep: noWait,
      onRetry: (i) => retries.push(i.reason),
    });
    const res = await f("https://rpc.example", { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(s.calls()).toBe(3);
    expect(retries).toEqual(["HTTP 429", "ECONNRESET"]);
  });

  it("does not retry a revert answered with 200", async () => {
    const revert = new Response(JSON.stringify({ error: { message: "execution reverted" } }), { status: 200 });
    const s = scripted([revert, rpcOk()]);
    const f = createRpcFetch({ retry: fastPolicy, bucket: openBucket(), fetchImpl: s.fetchImpl, sleep: noWait });
    await f("https://rpc.example");
    expect(s.calls()).toBe(1);
  });

  it("returns a final client error at once", async () => {
    const s = scripted([new Response("", { status: 400 })]);
    const f = createRpcFetch({ retry: fastPolicy, bucket: openBucket(), fetchImpl: s.fetchImpl, sleep: noWait });
    expect((await f("https://rpc.example")).status).toBe(400);
    expect(s.calls()).toBe(1);
  });

  it("gives up after the policy's attempts with the last reason", async () => {
    const s = scripted([new Response("", { status: 503 })]);
    const f = createRpcFetch({ retry: fastPolicy, bucket: openBucket(), fetchImpl: s.fetchImpl, sleep: noWait });
    await expect(f("https://rpc.example")).rejects.toThrow(/RPC_UNAVAILABLE: gave up after 4 attempts \(HTTP 503\)/);
    expect(s.calls()).toBe(4);
  });

  it("waits at least what Retry-After asks", async () => {
    const waits: number[] = [];
    const s = scripted([new Response("", { status: 429, headers: { "retry-after": "1" } }), rpcOk()]);
    const f = createRpcFetch({
      retry: fastPolicy,
      bucket: openBucket(),
      fetchImpl: s.fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
    });
    await f("https://rpc.example");
    expect(waits).toEqual([1000]);
  });

  it("stops at once when the caller aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return rpcOk();
    }) as typeof fetch;
    const f = createRpcFetch({ retry: fastPolicy, bucket: openBucket(), fetchImpl, sleep: noWait });
    await expect(f("https://rpc.example", { signal: controller.signal })).rejects.toThrow();
  });
});

describe("the pace for an endpoint (F13)", () => {
  it("is the measured default for a public endpoint, none for a local node, and set by environment when asked", () => {
    expect(budgetFor("https://testnet.hsk.xyz", {})).toEqual(DEFAULT_BUDGET);
    expect(DEFAULT_BUDGET.perSecond).toBeLessThanOrEqual(8); // the highest steady rate measured without a refusal
    for (const local of ["http://127.0.0.1:8545", "http://localhost:15888/rpc", "http://[::1]:8545"])
      expect(budgetFor(local, {})).toEqual(LOCAL_BUDGET);
    // a host that only starts like a local one is still paced
    expect(budgetFor("http://127.0.0.1.example.com", {})).toEqual(DEFAULT_BUDGET);
    expect(budgetFor("https://rpc.example", { GATEWAY_RPC_PER_SECOND: "20", GATEWAY_RPC_BURST: "10" })).toEqual({
      perSecond: 20,
      burst: 10,
    });
    expect(() => budgetFor("https://rpc.example", { GATEWAY_RPC_PER_SECOND: "fast" })).toThrow(/positive number/);
    expect(() => budgetFor("https://rpc.example", { GATEWAY_RPC_BURST: "0" })).toThrow(/positive number/);
    expect(() => budgetFor("https://rpc.example", { GATEWAY_RPC_BURST: "2.5" })).toThrow(/whole number/);
  });
});
