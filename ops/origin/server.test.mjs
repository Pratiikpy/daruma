// The origin's behaviour: what it caches and for how long, that identical reads share one upstream call, that only
// reads and only the named files and gateway routes pass, and that a refused upstream pauses everything.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeServer, RpcRelay, ttlFor } from "./server.mjs";

const SECRET = "s".repeat(32);

/** A fake node: answers every call with its own method and counts the requests it received. */
function fakeNode(handler = (c) => ({ result: `${c.method}:${JSON.stringify(c.params)}` })) {
  const seen = [];
  const fetchFn = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const calls = Array.isArray(body) ? body : [body];
    const out = calls.map((c) => ({ jsonrpc: "2.0", id: c.id, ...handler(c) }));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200 });
  };
  return { fetchFn, seen };
}

test("a block pinned by number is kept long, latest briefly, a log range with numbers for half a minute", () => {
  assert.equal(ttlFor("eth_call", [{}, "0x10"]), 3_600_000);
  assert.equal(ttlFor("eth_call", [{}, "latest"]), 1_500);
  assert.equal(ttlFor("eth_call", [{}]), 1_500, "no block named means latest");
  assert.equal(ttlFor("eth_getBlockByNumber", ["0x5", false]), 3_600_000);
  assert.equal(ttlFor("eth_getBlockByNumber", ["latest", false]), 1_500);
  assert.equal(ttlFor("eth_blockNumber", []), 1_500);
  assert.equal(ttlFor("eth_chainId", []), 3_600_000);
  assert.equal(ttlFor("web3_clientVersion", []), 3_600_000);
  assert.equal(ttlFor("eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x2" }]), 30_000);
  assert.equal(ttlFor("eth_getLogs", [{ fromBlock: "0x1", toBlock: "latest" }]), 1_500);
});

test("the same read twice is one upstream call; a changed argument is another; the clock expires the answer", async () => {
  const node = fakeNode();
  let t = 1_000_000;
  const relay = new RpcRelay({ upstream: "x", perSecond: 1000, fetchFn: node.fetchFn, now: () => t });
  const call = (id, params) => ({ jsonrpc: "2.0", id, method: "eth_call", params });
  const a = await relay.handle([call(1, [{ to: "0x1" }, "latest"])]);
  const b = await relay.handle([call(7, [{ to: "0x1" }, "latest"])]);
  assert.equal(node.seen.length, 1);
  assert.equal(b[0].id, 7, "each caller gets its own id back");
  assert.equal(a[0].result, b[0].result);
  await relay.handle([call(2, [{ to: "0x2" }, "latest"])]);
  assert.equal(node.seen.length, 2);
  t += 1_600;
  await relay.handle([call(3, [{ to: "0x1" }, "latest"])]);
  assert.equal(node.seen.length, 3, "after a block's time the read goes upstream again");
  await relay.handle([call(4, [{ to: "0x1" }, "0x10"])]);
  t += 1_000_000;
  await relay.handle([call(5, [{ to: "0x1" }, "0x10"])]);
  assert.equal(node.seen.length, 4, "a pinned block is still served from memory");
});

test("identical reads that arrive together share one upstream call, and a batch's misses go as one request", async () => {
  const node = fakeNode();
  const relay = new RpcRelay({ upstream: "x", perSecond: 1000, fetchFn: node.fetchFn });
  const c = (id) => ({ jsonrpc: "2.0", id, method: "eth_blockNumber", params: [] });
  const [x, y] = await Promise.all([relay.handle([c(1)]), relay.handle([c(2)])]);
  assert.equal(node.seen.length, 1);
  assert.deepEqual([x[0].id, y[0].id], [1, 2]);
  const batch = await relay.handle([
    { jsonrpc: "2.0", id: 10, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 11, method: "eth_getBalance", params: ["0x1", "latest"] },
    { jsonrpc: "2.0", id: 12, method: "eth_getBalance", params: ["0x2", "latest"] },
  ]);
  assert.equal(node.seen.length, 2, "three misses, one request");
  assert.deepEqual(
    batch.map((r) => r.id),
    [10, 11, 12],
  );
});

test("an upstream that refuses pauses every caller until its Retry-After, and nothing more is sent", async () => {
  let calls = 0;
  let t = 5_000;
  const fetchFn = async () => {
    calls += 1;
    return new Response("slow down", { status: 429, headers: { "retry-after": "20" } });
  };
  const relay = new RpcRelay({ upstream: "x", perSecond: 1000, fetchFn, now: () => t });
  const c = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };
  await assert.rejects(relay.handle([c]), (e) => e.retryAfterS === 20);
  await assert.rejects(relay.handle([{ ...c, method: "eth_chainId" }]), (e) => e.retryAfterS >= 19);
  assert.equal(calls, 1, "the second caller never reached the node");
});

async function started(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "origin-"));
  const record = join(dir, "record");
  await mkdir(record);
  // the agent is part-way through writing its second line
  await writeFile(join(record, "2026-12-02.jsonl"), '{"seq":0}\n{"seq":1,"half');
  await writeFile(join(dir, "secret.txt"), "do not serve");
  await mkdir(join(dir, "evidence", "view"), { recursive: true });
  await writeFile(join(dir, "evidence", "view", "twin.json"), "{}");
  await mkdir(join(dir, "deployments"));
  await writeFile(join(dir, "deployments", "133.json"), '{"chainId":133}');
  const gw = await new Promise((resolve) => {
    const seen = [];
    const s = createServer((req, res) => {
      seen.push([req.method, req.url, req.headers.authorization ?? ""]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"gateway":true}');
    });
    s.listen(0, "127.0.0.1", () => resolve({ s, seen, port: s.address().port }));
  });
  const node = fakeNode();
  const cfg = {
    secret: SECRET,
    recordDir: record,
    evidenceDir: join(dir, "evidence"),
    deploymentsDir: join(dir, "deployments"),
    rpcUpstream: "x",
    gatewayUrl: `http://127.0.0.1:${gw.port}`,
    rpcPerSecond: 1000,
    ...extra,
  };
  const server = makeServer(cfg);
  server.relay.fetchFn = node.fetchFn;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    server,
    gw,
    node,
    close: () => {
      server.close();
      gw.s.close();
    },
  };
}

test("/rpc needs the secret, relays reads only, and refuses writes and junk before anything is sent", async () => {
  const o = await started();
  const post = (body, headers = {}) =>
    fetch(`${o.base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const ok = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };
  assert.equal((await post(ok)).status, 401);
  assert.equal((await post(ok, { "x-daruma-origin": "wrong" })).status, 401);
  assert.equal((await post(ok, { "x-daruma-origin": SECRET })).status, 200);
  const send = { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: ["0x00"] };
  assert.equal((await post(send, { "x-daruma-origin": SECRET })).status, 403);
  assert.equal((await post([ok, send], { "x-daruma-origin": SECRET })).status, 403, "one write refuses the batch");
  assert.equal((await post([], { "x-daruma-origin": SECRET })).status, 400);
  assert.equal(
    (
      await post(
        Array.from({ length: 17 }, () => ok),
        { "x-daruma-origin": SECRET },
      )
    ).status,
    400,
  );
  assert.equal(o.node.seen.length, 1, "only the one valid read reached the node");
  o.close();
});

test("files are served by exact name from their folders and nothing else, however the path is written", async () => {
  const o = await started();
  const get = async (p) => (await fetch(`${o.base}${p}`)).status;
  assert.equal(await get("/files/record/2026-12-02.jsonl"), 200);
  assert.equal(
    await (await fetch(`${o.base}/files/record/2026-12-02.jsonl`)).text(),
    '{"seq":0}\n',
    "whole lines only",
  );
  assert.equal(await get("/files/deployments/133.json"), 200);
  assert.equal(await get("/files/evidence/view/twin.json"), 200);
  assert.deepEqual((await (await fetch(`${o.base}/files/record`)).json()).files, [
    { name: "2026-12-02.jsonl", size: 10 },
  ]);
  for (const bad of [
    "/files/record/..%2Fsecret.txt",
    "/files/record/%2e%2e/secret.txt",
    "/files/record/secret.txt",
    "/files/evidence/view/..%2F..%2Fsecret.txt",
    "/files/evidence/raw/anything.json",
    "/files/deployments/133-v1.json",
    "/files/../secret.txt",
    "/files/",
  ])
    assert.equal(await get(bad), 404, bad);
  o.close();
});

test("the gateway is reached only on its public routes, with the caller's own authorization passed along", async () => {
  const o = await started();
  const call = (method, p, headers = {}) =>
    fetch(`${o.base}/gw${p}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
  assert.equal((await call("GET", "/v1/rules", { authorization: "Bearer relay" })).status, 200);
  assert.equal((await call("POST", "/v1/rules", { authorization: "Bearer relay" })).status, 200);
  assert.equal((await call("POST", "/v1/keeper/intents")).status, 200);
  assert.equal((await call("GET", `/v1/keeper/intents/0x${"ab".repeat(32)}`)).status, 200);
  for (const [m, p] of [
    ["GET", "/v1/intents"],
    ["POST", "/v1/intents"],
    ["GET", "/v1/snapshot"],
    ["DELETE", "/v1/rules"],
    ["GET", "/v1/keeper/intents/abc"],
    ["GET", "/v1/events"],
    ["GET", "/v1/rules/../intents"],
  ])
    assert.equal((await call(m, p)).status, 404, `${m} ${p}`);
  assert.deepEqual(o.gw.seen[0], ["GET", "/v1/rules", "Bearer relay"]);
  assert.equal(o.gw.seen.length, 4, "nothing else reached the gateway");
  o.close();
});

test("every JSON-RPC method the site sends is relayed (the chain watcher asks web3_clientVersion first)", async () => {
  const { READ_METHODS } = await import("./server.mjs");
  for (const m of [
    "eth_call",
    "eth_getLogs",
    "eth_chainId",
    "eth_getBlockByNumber",
    "eth_blockNumber",
    "web3_clientVersion",
  ])
    assert.ok(READ_METHODS.has(m), m);
  for (const m of [
    "eth_sendRawTransaction",
    "eth_sendTransaction",
    "eth_sign",
    "personal_sign",
    "debug_traceCall",
    "admin_peers",
  ])
    assert.ok(!READ_METHODS.has(m), m);
});
