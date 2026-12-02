// Z2: verification in the browser (PRD V5, V5a). The pacer batches, keeps a gap, waits out a readable 429 for exactly
// its `Retry-After`, backs off from a refusal the browser cannot read, and stops at once when the visitor switches; the
// run verifies a record the core wrote against anchors read through it, fails a tampered byte at its entry, and refuses
// a short anchor list, another vault's book and the wrong chain. The relay passes reads only; the record route says
// when there is none.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { resetRpcPauses } from "../../src/server/live";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  toHex,
  type Address,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decisionBookAbi } from "@daruma/abi";
import { parse, tamper } from "@daruma/verify";
import { GET as recordRoute } from "../../src/app/api/record/route";
import { GET as rpcRoute, POST as rpcPost } from "../../src/app/api/rpc/route";
import { Aborted, BATCH, PacedRpc, RpcFailed, type RpcDeps, type Wait } from "../../src/lib/verify/rpc";
import { genesis, locate, tamperPoint, verifyInBrowser } from "../../src/lib/verify/run";

const RECORD = readFileSync(join(__dirname, "..", "fixture", "chat", "record", "2026-11-29.jsonl"), "utf8");
const BOOK = getAddress("0x2222222222222222222222222222222222222222");

/** A fake JSON-RPC node over the given anchors; each request may first be refused by `refusals`. */
function node(
  anchors: { root: string; from: number; to: number; prev: string }[],
  opts: { chainId?: number; anchorCount?: number; lastRoot?: string; refusals?: (Response | Error)[] } = {},
) {
  const sent: unknown[][] = [];
  const refusals = [...(opts.refusals ?? [])];
  const topic = encodeEventTopics({ abi: decisionBookAbi, eventName: "Anchored" })[0];
  const answer = (c: { id: number; method: string; params: unknown[] }) => {
    if (c.method === "eth_chainId") return `0x${(opts.chainId ?? 177).toString(16)}`;
    if (c.method === "eth_blockNumber") return "0x2710";
    if (c.method === "eth_call") {
      const data = (c.params[0] as { data: string }).data;
      const name = data.startsWith(encodeFn("anchorCount")) ? "anchorCount" : "lastRoot";
      return name === "anchorCount"
        ? encodeFunctionResult({
            abi: decisionBookAbi,
            functionName: "anchorCount",
            result: BigInt(opts.anchorCount ?? anchors.length),
          })
        : encodeFunctionResult({
            abi: decisionBookAbi,
            functionName: "lastRoot",
            result: (opts.lastRoot ?? anchors.at(-1)?.root ?? `0x${"00".repeat(32)}`) as `0x${string}`,
          });
    }
    // eth_getLogs: every anchor in the first chunk
    const from = BigInt((c.params[0] as { fromBlock: string }).fromBlock);
    if (from !== 0n) return [];
    return anchors.map((a, i) => ({
      address: BOOK,
      topics: [topic, `0x${i.toString(16).padStart(64, "0")}`],
      data: encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint64" }, { type: "uint64" }, { type: "bytes32" }],
        [a.root as `0x${string}`, BigInt(a.from), BigInt(a.to), a.prev as `0x${string}`],
      ),
    }));
  };
  const deps: RpcDeps = {
    fetch: async (_url, init) => {
      const r = refusals.shift();
      if (r instanceof Error) throw r;
      if (r !== undefined) return r;
      const batch = JSON.parse(init.body ?? "[]") as { id: number; method: string; params: unknown[] }[];
      sent.push(batch);
      return new Response(JSON.stringify(batch.map((c) => ({ jsonrpc: "2.0", id: c.id, result: answer(c) }))));
    },
    sleep: async (_ms, signal) => {
      if (signal.aborted) throw new Aborted("aborted");
    },
  };
  return { deps, sent };
}

const encodeFn = (name: "anchorCount" | "lastRoot"): string =>
  // the selector only: what the fake node tells the two calls apart by
  name === "anchorCount" ? "0x" + selector("anchorCount()") : "0x" + selector("lastRoot()");
const selector = (sig: string): string => keccak256(toHex(sig)).slice(2, 10);

const entries = parse(RECORD);
const ROOT = `0x${entries.at(-1)!.hash}`;
const ONE = [{ root: ROOT, from: 0, to: entries.length - 1, prev: `0x${"00".repeat(32)}` }];
const TARGET = { chainId: 177, book: BOOK, fromBlock: 0n };

describe("the pacer", () => {
  it("sends calls in batches of at most eight", async () => {
    const n = node(ONE);
    const rpc = new PacedRpc("https://rpc", "post", () => undefined, n.deps);
    const calls = Array.from({ length: 17 }, () => ({ method: "eth_blockNumber", params: [] }));
    expect(await rpc.all(calls)).toHaveLength(17);
    expect(n.sent.map((b) => b.length)).toEqual([BATCH, BATCH, 1]);
  });

  it("waits out a readable 429 for exactly its Retry-After, and says so", async () => {
    const waits: (Wait | null)[] = [];
    const slept: number[] = [];
    const n = node(ONE, { refusals: [new Response("", { status: 429, headers: { "retry-after": "300" } })] });
    const rpc = new PacedRpc("https://rpc", "post", (w) => waits.push(w), {
      ...n.deps,
      sleep: async (ms) => void slept.push(ms),
    });
    expect(await rpc.all([{ method: "eth_chainId", params: [] }])).toEqual(["0xb1"]);
    expect(waits[0]).toEqual({ kind: "retry-after", seconds: 300, attempt: 1 });
    expect(slept).toContain(300_000);
  });

  it("backs off from a 429 whose Retry-After it cannot read, and says it is not the RPC's figure", async () => {
    const waits: Wait[] = [];
    const n = node(ONE, { refusals: [new Response("", { status: 429 })] });
    const rpc = new PacedRpc("https://rpc", "post", (w) => w && waits.push(w), n.deps);
    await rpc.all([{ method: "eth_chainId", params: [] }]);
    expect(waits).toEqual([{ kind: "refused", seconds: 5, attempt: 1 }]);
  });

  it("backs off from a refusal it cannot read (no CORS header), 5 s then 10 s, and says so", async () => {
    const waits: Wait[] = [];
    const n = node(ONE, { refusals: [new TypeError("Failed to fetch"), new TypeError("Failed to fetch")] });
    const rpc = new PacedRpc("https://rpc", "post", (w) => w && waits.push(w), n.deps);
    await rpc.all([{ method: "eth_chainId", params: [] }]);
    expect(waits.map((w) => [w.kind, w.seconds])).toEqual([
      ["unreadable", 5],
      ["unreadable", 10],
    ]);
  });

  it("stops at once when the visitor switches RPC during a wait", async () => {
    const n = node(ONE, { refusals: [new Response("", { status: 429, headers: { "retry-after": "300" } })] });
    const box: { rpc?: PacedRpc } = {};
    const rpc = new PacedRpc("https://rpc", "post", (w) => w && box.rpc?.abort(), n.deps);
    box.rpc = rpc;
    await expect(rpc.all([{ method: "eth_chainId", params: [] }])).rejects.toBeInstanceOf(Aborted);
  });

  it("fails with the RPC's own words on a JSON-RPC error", async () => {
    const rpc = new PacedRpc("https://rpc", "post", () => undefined, {
      fetch: async (_u, i) => {
        const [c] = JSON.parse(i.body ?? "[]") as { id: number }[];
        return new Response(
          JSON.stringify([{ jsonrpc: "2.0", id: c?.id, error: { message: "block range too large" } }]),
        );
      },
      sleep: async () => undefined,
    });
    await expect(rpc.all([{ method: "eth_getLogs", params: [] }])).rejects.toThrow(
      new RpcFailed("eth_getLogs: block range too large"),
    );
  });
});

describe("verifying in the browser", () => {
  it("verifies a record the core wrote against its anchor read from the chain", async () => {
    const n = node(ONE);
    const o = await verifyInBrowser(RECORD, TARGET, new PacedRpc("https://rpc", "post", () => undefined, n.deps));
    expect(o.ok).toBe(true);
    expect(o.count).toBe(entries.length);
    expect(o.anchors).toBe(1);
    expect(o.signedBy).toBe(genesis(RECORD).key);
    expect(o.requests).toBe(3);
  });

  it("fails a tampered byte at the entry it was changed in", async () => {
    const at = tamperPoint(RECORD, 4);
    const where = locate(RECORD, at);
    const o = await verifyInBrowser(
      tamper(RECORD, at),
      TARGET,
      new PacedRpc("https://rpc", "post", () => undefined, node(ONE).deps),
    );
    expect(o.ok).toBe(false);
    expect(o.brokenAt).toBe(where.entry);
  });

  it("refuses an anchor list shorter than the book's own count", async () => {
    const o = await verifyInBrowser(
      RECORD,
      TARGET,
      new PacedRpc("https://rpc", "post", () => undefined, node(ONE, { anchorCount: 2 }).deps),
    );
    expect(o.ok).toBe(false);
    expect(o.anchorProblems.join(" ")).toContain("the book holds 2 anchors, 1 were read");
  });

  it("refuses a record that belongs to another book, and an RPC of another chain", async () => {
    const other = { ...TARGET, book: getAddress("0x3333333333333333333333333333333333333333") as Address };
    const o = await verifyInBrowser(
      RECORD,
      other,
      new PacedRpc("https://rpc", "post", () => undefined, node(ONE).deps),
    );
    expect(o.ok).toBe(false);
    expect(o.anchorProblems[0]).toContain("the record belongs to the book");
    await expect(
      verifyInBrowser(
        RECORD,
        TARGET,
        new PacedRpc("https://rpc", "post", () => undefined, node(ONE, { chainId: 133 }).deps),
      ),
    ).rejects.toThrow("the RPC serves chain 133, not chain 177");
  });
});

describe("the relay and the record route", () => {
  afterEach(() => vi.unstubAllEnvs());
  const ask = (b: unknown) =>
    rpcRoute(new NextRequest(`http://localhost/api/rpc?b=${encodeURIComponent(JSON.stringify(b))}`));

  it("relays reads only: a transaction, a batch too large and junk are refused before anything is sent", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const send = await ask([{ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }]);
    expect(send.status).toBe(403);
    const big = await ask(
      Array.from({ length: 9 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "eth_chainId", params: [] })),
    );
    expect(big.status).toBe(400);
    const junk = await rpcRoute(new NextRequest("http://localhost/api/rpc?b=not-json"));
    expect(junk.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  const post = (b: unknown, type = "application/json") =>
    rpcPost(
      new NextRequest("http://localhost/api/rpc", {
        method: "POST",
        headers: { "content-type": type },
        body: typeof b === "string" ? b : JSON.stringify(b),
      }),
    );

  it("bounds an eth_call: at most one block's gas and a few overridden accounts (independent audit, 2026-12-02)", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const call = (gas: string | undefined, accounts: number) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [
        { to: "0x" + "11".repeat(20), data: "0x", ...(gas === undefined ? {} : { gas }) },
        "latest",
        Object.fromEntries(Array.from({ length: accounts }, (_, i) => [`0x${i.toString(16).padStart(40, "0")}`, {}])),
      ],
    });
    expect((await post([call("0x" + (30_000_001).toString(16), 0)])).status).toBe(400);
    expect((await post([call(undefined, 17)])).status).toBe(400);
    expect((await post([{ ...call(undefined, 0), params: ["not a call", "latest"] }])).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("takes a batch too long for a URL as a POST, under the same rules (the attack panel's overrides)", async () => {
    // a call carrying a contract's code as an override: far past the query string's limit
    const code = "0x" + "60".repeat(7_000);
    const long = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ to: "0x" + "11".repeat(20) }, "latest", { ["0x" + "22".repeat(20)]: { code } }],
      },
    ];
    expect((await ask(long)).status).toBe(400);
    const relayed = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response('[{"jsonrpc":"2.0","id":1,"result":"0x"}]'));
    const ok = await post(long);
    expect(ok.status).toBe(200);
    expect(relayed).toHaveBeenCalledTimes(1);
    relayed.mockRestore();
  });

  it("refuses by POST what it refuses by GET, before anything is sent", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }])).status).toBe(
      403,
    );
    expect(
      (await post(Array.from({ length: 9 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "eth_chainId", params: [] }))))
        .status,
    ).toBe(400);
    expect((await post("not-json")).status).toBe(400);
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }], "text/plain")).status).toBe(400);
    expect((await post("x".repeat(256_001))).status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("bounds what it relays: a log range, a body sent without a length, a slow chain", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const logs = (f: Record<string, unknown>) => post([{ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [f] }]);
    const book = "0x" + "ab".repeat(20);
    expect((await logs({ address: book, fromBlock: "0x1", toBlock: "0x2712" })).status).toBe(400); // 10,001 blocks
    expect((await logs({ fromBlock: "0x1", toBlock: "0x10" })).status).toBe(400);
    expect((await logs({ address: book, fromBlock: "earliest", toBlock: "latest" })).status).toBe(400);
    expect((await logs({ address: book, fromBlock: "0x10", toBlock: "0x1" })).status).toBe(400);
    // a body streamed with no length is counted as it arrives, and cut off past the limit
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("x".repeat(8_000)));
        c.close();
      },
    });
    const chunked = await rpcPost(
      new NextRequest("http://localhost/api/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1]),
    );
    expect(chunked.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    // a chain that does not answer in time: a 502 that names no address
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const slow = vi.spyOn(globalThis, "fetch").mockRejectedValue(timeout);
    const r = await post([{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }]);
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: { message: string } }).error.message).toBe("HSK Chain did not answer in time");
    slow.mockRestore();
  });

  it("holds off while HSK Chain has asked this site to wait: no visitor's batch reaches it (F7, H1)", async () => {
    resetRpcPauses();
    const call = [{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }];
    const busy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 429, headers: { "retry-after": "60" } }));
    const first = await post(call);
    expect(first.status).toBe(429);
    expect(busy).toHaveBeenCalledTimes(1);
    // the next visitor is answered here, with the time left, and nothing is sent upstream
    const second = await post(call);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(50);
    expect(busy).toHaveBeenCalledTimes(1);
    busy.mockRestore();
    resetRpcPauses();
  });

  it("says when this site publishes no record", async () => {
    vi.stubEnv("DARUMA_RECORD_DIR", "");
    const r = await recordRoute(new NextRequest("http://localhost/api/record"));
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { message: string } }).error.message).toBe(
      "This site does not publish the agent's record.",
    );
  });

  it("serves the record's daily files in order as a download", async () => {
    vi.stubEnv("DARUMA_RECORD_DIR", join(__dirname, "..", "fixture", "chat", "record"));
    const r = await recordRoute(new NextRequest("http://localhost/api/record"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toContain("daruma-record.jsonl");
    expect(await r.text()).toBe(RECORD);
  });
});
