// Z7b: the server's chain reads survive the public RPC's rate limit, and do not cause it. Measured before: nine
// requests a block and about 150 a minute with one page open; the RPC's 429 then failed every screen.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress, type PublicClient } from "viem";
import { readCardFacts } from "../../src/server/read";
import { readControlFacts, resetControlReads } from "../../src/server/controls";
import { APP_PACE, busyUntil, pacedFetch, paceFromEnv, resetRpcPauses, RpcBusyError } from "../../src/server/live";
import { busyAnswer, busyResponse } from "../../src/server/busy";
import { cachedReader, KEEP_WARM_MS, SERVE_FRESH_MS } from "../../src/server/cached";

const RPC = "https://rpc.example/";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetRpcPauses();
});

describe("the server's paced reads", () => {
  it("pause every read to that RPC for as long as a 429 asks, sending nothing meanwhile", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const fetch = vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "30" } }));
    vi.stubGlobal("fetch", fetch);
    await expect(pacedFetch(RPC, {})).rejects.toMatchObject({ name: "RpcBusyError", until: 1_030_000 });
    await expect(pacedFetch(RPC, {})).rejects.toBeInstanceOf(RpcBusyError);
    expect(fetch).toHaveBeenCalledTimes(1);
    // another RPC is not paused
    fetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect((await pacedFetch("https://other.example/", {})).status).toBe(200);
    // once the wait is over, the next read is sent
    vi.setSystemTime(1_030_001);
    fetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect((await pacedFetch(RPC, {})).status).toBe(200);
  });

  it("keep a steady pace to a remote RPC, queue a burst briefly, refuse a long queue, and never pace a local node (F13)", async () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    // the burst goes at once
    for (let i = 0; i < APP_PACE.burst; i++) await pacedFetch(RPC, {});
    expect(fetch).toHaveBeenCalledTimes(APP_PACE.burst);
    // the next waits its turn: nothing is sent until the pace allows it
    const next = pacedFetch(RPC, {});
    await vi.advanceTimersByTimeAsync(1000 / APP_PACE.perSecond - 10);
    expect(fetch).toHaveBeenCalledTimes(APP_PACE.burst);
    await vi.advanceTimersByTimeAsync(20);
    expect((await next).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(APP_PACE.burst + 1);
    // a queue longer than 8 s is refused as busy rather than hanging a page; the ones within it are sent in turn
    fetch.mockClear();
    const queued = Array.from({ length: 80 }, () => pacedFetch(RPC, {}).catch((e: unknown) => e));
    await vi.runAllTimersAsync();
    const results = await Promise.all(queued);
    const sent = results.filter((r) => r instanceof Response).length;
    expect(sent).toBe(8000 / (1000 / APP_PACE.perSecond)); // 8 s of turns at the pace
    expect(results.slice(sent).every((r) => r instanceof RpcBusyError)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(sent);
    // a node on this machine is never paced
    fetch.mockClear();
    for (let i = 0; i < 50; i++) await pacedFetch("http://127.0.0.1:8545/", {});
    expect(fetch).toHaveBeenCalledTimes(50);
  });

  it("waits 10 s when no wait is said, and at most 300 s whatever is said", async () => {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 429 })),
    );
    await expect(pacedFetch(RPC, {})).rejects.toMatchObject({ until: 10_000 });
    resetRpcPauses();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "86400" } })),
    );
    await expect(pacedFetch(RPC, {})).rejects.toMatchObject({ until: 300_000 });
  });

  it("is found inside whatever a library wrapped it in", () => {
    const wrapped = Object.assign(new Error("HTTP request failed."), {
      cause: Object.assign(new Error("fetch failed"), { cause: new RpcBusyError(42_000) }),
    });
    expect(busyUntil(wrapped)).toBe(42_000);
    expect(busyUntil(new Error("other"))).toBeNull();
  });

  it("is answered by a route with its own code, the seconds to wait and a sentence in both languages", async () => {
    const b = busyAnswer(new RpcBusyError(1_030_000), 1_000_000);
    expect(b).toMatchObject({ code: "RPC_BUSY", retryAfter: 30 });
    expect(b?.said.en).toBe(
      "HSK Chain's public RPC asked us to wait 30 s. Nothing was read or sent; try again at 00:17:10 UTC.",
    );
    expect(b?.said.ko).toMatch(/30초/);
    const res = busyResponse(b!);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(busyAnswer(new Error("other"))).toBeNull();
  });
});

describe("a screen's reading while the RPC asks to wait", () => {
  beforeEach(() => vi.useRealTimers());

  it("says a first read still on its way is pending, not failed, and then shows it when it lands", async () => {
    let land: (v: { block: bigint }) => void = () => undefined;
    const reader = cachedReader<{ block: bigint }>(
      "f2-pending-test",
      () => new Promise((resolve) => (land = resolve)),
      50,
      50,
    );
    reader.reset();
    const client = { getBlockNumber: async () => 7n } as unknown as PublicClient;
    const vault = getAddress("0x58767cdfc12aa4b289f2cb330b35960058db58fa");
    const slow = await reader.read(client, vault);
    expect(slow.ok).toBe(false);
    expect(!slow.ok && slow.pending && slow.last === null && slow.busyUntil === null).toBe(true);
    land({ block: 7n });
    await new Promise((r) => setTimeout(r, 0));
    expect(await reader.read(client, vault)).toEqual({ ok: true, facts: { block: 7n } });
  });

  it("does not call a refused read pending", async () => {
    const reader = cachedReader<{ block: bigint }>(
      "f2-refused-test",
      async () => {
        throw new Error("connection refused");
      },
      50,
      50,
    );
    reader.reset();
    const client = { getBlockNumber: async () => 7n } as unknown as PublicClient;
    const r = await reader.read(client, getAddress("0x58767cdfc12aa4b289f2cb330b35960058db58fa"));
    expect(!r.ok && r.pending).toBe(false);
  });

  it("is the last good reading, with when the next read will be", async () => {
    let fail = false;
    const reader = cachedReader<{ block: bigint }>(
      "z7b-test",
      async () => {
        if (fail) throw Object.assign(new Error("HTTP request failed."), { cause: new RpcBusyError(9_000) });
        return { block: 7n };
      },
      2_000,
      2_000,
    );
    reader.reset();
    const client = {
      getBlockNumber: async () => {
        if (fail) throw new RpcBusyError(9_000);
        return 8n;
      },
    } as unknown as PublicClient;
    const vault = getAddress("0x58767cdfc12aa4b289f2cb330b35960058db58fa");
    expect(await reader.read(client, vault)).toEqual({ ok: true, facts: { block: 7n } });
    fail = true;
    // the reading is past the age served as it is, so a read of the chain is due
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + SERVE_FRESH_MS + 1 });
    try {
      expect(await reader.read(client, vault)).toEqual({
        ok: false,
        error: "RPC_BUSY",
        pending: false,
        last: { block: 7n },
        busyUntil: 9_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a screen's reading under 30 s old (F4)", () => {
  const vault = getAddress("0x58767cdfc12aa4b289f2cb330b35960058db58fa");
  afterEach(() => vi.useRealTimers());

  it("is served as it is, with no request to the chain", async () => {
    let reads = 0;
    let heads = 0;
    const reader = cachedReader<{ block: bigint }>("f4-fresh", async () => ({ block: BigInt(++reads) }), 2_000, 2_000);
    reader.reset();
    const client = { getBlockNumber: async () => (heads++, 99n) } as unknown as PublicClient;
    await reader.read(client, vault);
    expect(await reader.read(client, vault)).toEqual({ ok: true, facts: { block: 1n } });
    expect([reads, heads]).toEqual([1, 0]);
    // past the age: the chain is asked, and a newer block is read
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + SERVE_FRESH_MS + 1 });
    expect(await reader.read(client, vault)).toEqual({ ok: true, facts: { block: 2n } });
    expect([reads, heads]).toEqual([2, 1]);
  });

  it("is kept under that age while the server runs, and the keep-warm reads pause while the RPC asks to wait", async () => {
    vi.useFakeTimers();
    let reads = 0;
    let busy = false;
    const reader = cachedReader<{ block: bigint }>(
      "f4-warm",
      async () => {
        reads += 1;
        if (busy)
          throw Object.assign(new Error("HTTP request failed."), { cause: new RpcBusyError(Date.now() + 60_000) });
        return { block: BigInt(reads) };
      },
      2_000,
      2_000,
    );
    reader.reset();
    const client = { getBlockNumber: async () => 1n } as unknown as PublicClient;
    reader.warm(client, vault);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(KEEP_WARM_MS);
    expect(reads).toBe(2);
    busy = true;
    await vi.advanceTimersByTimeAsync(KEEP_WARM_MS);
    expect(reads).toBe(3);
    // asked to wait a minute: no read inside it, and the reads resume once it has passed
    await vi.advanceTimersByTimeAsync(KEEP_WARM_MS * Math.floor(60_000 / KEEP_WARM_MS));
    expect(reads).toBe(3);
    busy = false;
    await vi.advanceTimersByTimeAsync(KEEP_WARM_MS * 2);
    expect(reads).toBeGreaterThan(3);
    reader.reset();
  });
});

// ------------------------------------------------------------------------------------------------ one request a block

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const QUOTE = A(1);
const FEED = A(2);
const POOL = A(3);
const ASSET = A(4);
const AGENT = A(5);

/** A chain stub that answers every read the card makes and counts the requests. */
function stubChain(state: { poolCount: bigint; agent: `0x${string}` }) {
  const calls = { multicall: 0, getBalance: 0, getBlockNumber: 0, getChainId: 0 };
  const answer = (fn: string): unknown => {
    switch (fn) {
      case "QUOTE":
        return QUOTE;
      case "REFERENCE":
        return FEED;
      case "symbol":
        return "TKN";
      case "decimals":
        return 18;
      case "getBlockNumber":
        return 100n;
      case "getCurrentBlockTimestamp":
        return 1_000n;
      case "getEthBalance":
        return 5n;
      case "poolCount":
        return state.poolCount;
      case "nav":
        return 7n;
      case "paused":
      case "entriesPaused":
        return false;
      case "currentMandate":
        return {
          maxTradesPerDay: 10,
          dailyNotionalQuote: 1n,
          dailyCostQuote: 1n,
          dailyLossBps: 1,
          expiry: 9n,
          maxTradeQuote: 1n,
          stopLossBps: 1,
          heartbeatTimeout: 1,
        };
      case "riskState":
        return [1n, 2n, 3n, 4, 5n, 6n, 7n, 8n, 9, 10n, 11n];
      case "owner":
      case "guardian":
        return A(9);
      case "agentState":
        return [state.agent, 99n];
      case "entriesPausedReason":
        return `0x${"0".repeat(64)}`;
      case "balanceOf":
        return 50n;
      case "poolList":
        return POOL;
      case "pools":
        return { asset: ASSET, assetIsToken0: true, enabled: true, sellOnly: false, minLiquidity: 1000n };
      case "LOOSEN_DELAY":
        return 3600;
      case "queuedMandate":
        return [{ version: 0n }, 0n];
      case "sigNonce":
        return 4n;
      case "pendingPoolState":
        return [A(0), 0n, 0n];
      case "positions":
        return [1n, 2n, 0n, 0n, 0n];
      case "slot0":
        return [0n, 5, 0, 0, 0, 0, true];
      case "read":
        return [7, 0n, true];
      default:
        throw new Error(`unexpected read ${fn}`);
    }
  };
  const client = {
    uid: `stub-${Math.random()}`,
    chain: { id: 133 },
    multicall: async ({
      contracts,
      allowFailure,
    }: {
      contracts: { functionName: string }[];
      allowFailure: boolean;
    }) => {
      calls.multicall++;
      const out = contracts.map((c) => answer(c.functionName));
      return allowFailure ? out.map((result) => ({ status: "success", result })) : out;
    },
    getBalance: async () => (calls.getBalance++, 5n),
    getBlockNumber: async () => (calls.getBlockNumber++, 100n),
    getChainId: async () => (calls.getChainId++, 133),
    // the node names itself once, with the fixed facts: a live network here
    request: async ({ method }: { method: string }) =>
      method === "web3_clientVersion" ? "Geth/v1.14.0" : Promise.reject(new Error(method)),
  } as unknown as PublicClient;
  return { client, calls };
}

describe("the live card's read", () => {
  it("is one request a block once the vault's fixed facts are known", async () => {
    const state = { poolCount: 1n, agent: AGENT };
    const { client, calls } = stubChain(state);
    const vault = A(100);
    const cold = await readCardFacts(client, vault);
    expect(cold.block).toBe(100n);
    expect(cold.positions).toHaveLength(1);
    const coldRequests = calls.multicall + calls.getBalance;
    for (const k of Object.keys(calls)) calls[k as keyof typeof calls] = 0;
    const warm = await readCardFacts(client, vault);
    expect(calls).toEqual({ multicall: 1, getBalance: 0, getBlockNumber: 0, getChainId: 0 });
    expect(warm).toEqual(cold);
    expect(coldRequests).toBeLessThanOrEqual(8);
  });

  it("reads a newly listed pool and a new agent once, then is one request again", async () => {
    const state = { poolCount: 1n, agent: AGENT as `0x${string}` };
    const { client, calls } = stubChain(state);
    const vault = A(101);
    await readCardFacts(client, vault);
    state.poolCount = 2n;
    state.agent = A(6);
    for (const k of Object.keys(calls)) calls[k as keyof typeof calls] = 0;
    const f = await readCardFacts(client, vault);
    expect(f.positions).toHaveLength(2);
    expect(f.roles.agent).toBe(A(6));
    expect(calls.getBalance).toBe(1);
    for (const k of Object.keys(calls)) calls[k as keyof typeof calls] = 0;
    await readCardFacts(client, vault);
    expect(calls).toEqual({ multicall: 1, getBalance: 0, getBlockNumber: 0, getChainId: 0 });
  });

  it("never shows part of a card: a failed read fails it, the valuation aside", async () => {
    const { client } = stubChain({ poolCount: 1n, agent: AGENT });
    const vault = A(102);
    await readCardFacts(client, vault);
    // the same client, so its fixed facts are known: only the block's one call fails
    (client as unknown as { multicall: unknown }).multicall = async ({
      contracts,
    }: {
      contracts: { functionName: string }[];
    }) =>
      contracts.map((c) =>
        c.functionName === "nav"
          ? { status: "failure", error: new Error("twap unavailable") }
          : c.functionName === "riskState"
            ? { status: "failure", error: new Error("reverted") }
            : { status: "success", result: c.functionName === "getBlockNumber" ? 100n : 0n },
      );
    await expect(readCardFacts(client, vault)).rejects.toThrow("reverted");
  });
});

describe("the controls' read", () => {
  it("is one request once the vault's fixed facts are known, and shared by everyone asking at once", async () => {
    resetControlReads();
    const { client, calls } = stubChain({ poolCount: 1n, agent: AGENT });
    const vault = A(200);
    const cold = await readControlFacts(client, vault);
    expect(cold.assets).toEqual([{ symbol: "TKN", pool: POOL, enabled: true, sellOnly: false, minLiquidity: 1000n }]);
    expect(cold.sigNonce).toBe(4n);
    expect(cold.loosenDelay).toBe(3600);
    // twenty visitors polling at the same moment: the read made a moment ago is theirs
    for (const k of Object.keys(calls)) calls[k as keyof typeof calls] = 0;
    const all = await Promise.all(Array.from({ length: 20 }, () => readControlFacts(client, vault)));
    expect(calls.multicall).toBe(0);
    expect(all.every((f) => f === all[0])).toBe(true);
    // a second later the head is read again, in one request
    resetControlReads();
    await readControlFacts(client, vault);
    for (const k of Object.keys(calls)) calls[k as keyof typeof calls] = 0;
    await new Promise((r) => setTimeout(r, 1_050));
    await readControlFacts(client, vault);
    expect(calls).toEqual({ multicall: 1, getBalance: 0, getBlockNumber: 0, getChainId: 0 });
  });

  it("does not share a failed read: the next caller reads again", async () => {
    resetControlReads();
    const { client } = stubChain({ poolCount: 1n, agent: AGENT });
    const vault = A(201);
    await readControlFacts(client, vault);
    await new Promise((r) => setTimeout(r, 1_050));
    const real = (client as unknown as { multicall: (...a: unknown[]) => unknown }).multicall;
    (client as unknown as { multicall: unknown }).multicall = async () => {
      throw new RpcBusyError(Date.now() + 5_000);
    };
    await expect(readControlFacts(client, vault)).rejects.toBeInstanceOf(RpcBusyError);
    (client as unknown as { multicall: unknown }).multicall = real;
    expect((await readControlFacts(client, vault)).sigNonce).toBe(4n);
  });
});

describe("the pace a deployment sets", () => {
  it("is 6 a second with bursts of 6 when nothing is set", () => {
    expect(paceFromEnv({})).toEqual({ perSecond: 6, burst: 6 });
    expect(APP_PACE).toEqual({ perSecond: 6, burst: 6 });
  });
  it("takes a lower pace for a site sharing its address with the agent, the burst no larger than the pace", () => {
    expect(paceFromEnv({ DARUMA_RPC_PER_SECOND: "2" })).toEqual({ perSecond: 2, burst: 2 });
    expect(paceFromEnv({ DARUMA_RPC_PER_SECOND: "0.5" })).toEqual({ perSecond: 0.5, burst: 1 });
    expect(paceFromEnv({ DARUMA_RPC_PER_SECOND: "3", DARUMA_RPC_BURST: "1" })).toEqual({ perSecond: 3, burst: 1 });
  });
  it("refuses a value that is not a positive number", () => {
    expect(() => paceFromEnv({ DARUMA_RPC_PER_SECOND: "fast" })).toThrow(/positive number/);
    expect(() => paceFromEnv({ DARUMA_RPC_PER_SECOND: "0" })).toThrow(/positive number/);
    expect(() => paceFromEnv({ DARUMA_RPC_BURST: "-1" })).toThrow(/positive number/);
  });
});
