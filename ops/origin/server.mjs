// The origin: what the public site (on Vercel) reads from the machine the agent and the gateway run on.
//
// It serves three things and nothing else:
//   /files/...  the agent's signed record, the deployment manifests and the evidence views, read only, by name
//   /rpc        a read-only, cached and paced relay to HSK Chain's public RPC, so every site instance shares one
//               request budget and one cache instead of each sending its own (the public RPC bans an address that
//               bursts, and a serverless host brings many addresses and instances)
//   /gw/...     the gateway's few public routes for the owner's signed rules and changes, nothing else of it
//
// Settings (environment): ORIGIN_SECRET (required: /rpc answers only a caller that sends it), ORIGIN_PORT (15900),
// RECORD_DIR, EVIDENCE_DIR, DEPLOYMENTS_DIR, RPC_UPSTREAM, GATEWAY_URL, RPC_PER_SECOND (3).
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { timingSafeEqual } from "node:crypto";

/** JSON-RPC methods relayed: reads only. */
export const READ_METHODS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_call",
  "eth_getLogs",
  "eth_getCode",
  "eth_getBalance",
  "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_getTransactionCount",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_estimateGas",
  "net_version",
  "web3_clientVersion",
]);

/** The gateway routes the public site uses (the owner's signed rule and change relay): method and path. */
export const GATEWAY_ROUTES = [
  ["GET", /^\/v1\/rules$/],
  ["POST", /^\/v1\/rules$/],
  ["POST", /^\/v1\/keeper\/intents$/],
  ["GET", /^\/v1\/keeper\/intents\/0x[0-9a-fA-F]{64}$/],
];

const TTL_LATEST_MS = 1_500;
const TTL_RECENT_LOGS_MS = 30_000;
const TTL_IMMUTABLE_MS = 3_600_000;
const MAX_CACHE = 4_000;
const MAX_BODY = 262_144;
const BLOCK_TAGS = new Set(["latest", "pending", "safe", "finalized"]);

/** How long a read's answer may be reused, in ms: a block pinned by number never changes; "latest" is stale in about
 *  one block; a log range with numbers is kept briefly because its newest blocks can still be replaced. */
export function ttlFor(method, params) {
  if (method === "eth_chainId" || method === "net_version" || method === "web3_clientVersion") return TTL_IMMUTABLE_MS;
  const tagAt = { eth_call: 1, eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getBlockByNumber: 0 };
  if (method === "eth_getBlockByHash") return TTL_IMMUTABLE_MS;
  if (method === "eth_getStorageAt") return numbered(params[2]) ? TTL_IMMUTABLE_MS : TTL_LATEST_MS;
  if (method === "eth_getLogs") {
    const f = params[0] ?? {};
    return numbered(f.fromBlock) && numbered(f.toBlock) ? TTL_RECENT_LOGS_MS : TTL_LATEST_MS;
  }
  if (method in tagAt) return numbered(params[tagAt[method]]) ? TTL_IMMUTABLE_MS : TTL_LATEST_MS;
  if (method === "eth_getTransactionReceipt" || method === "eth_getTransactionByHash") return TTL_LATEST_MS;
  return TTL_LATEST_MS;
}

const numbered = (x) => typeof x === "string" && /^0x[0-9a-fA-F]+$/.test(x) && !BLOCK_TAGS.has(x);

/** A token bucket paced for the public RPC: `perSecond` requests a second, bursts of the same size. */
export class Pacer {
  constructor(perSecond, now = Date.now) {
    this.perSecond = perSecond;
    this.now = now;
    this.tokens = perSecond;
    this.at = now();
    this.lane = Promise.resolve();
    this.pausedUntil = 0;
  }
  /** When this caller may send, in ms from now (0 = at once); queued callers are served in order. */
  async turn() {
    const run = this.lane.then(async () => {
      const t = this.now();
      if (t < this.pausedUntil)
        throw Object.assign(new Error("paused"), { retryAfterS: Math.ceil((this.pausedUntil - t) / 1000) });
      this.tokens = Math.min(this.perSecond, this.tokens + ((t - this.at) / 1000) * this.perSecond);
      this.at = t;
      if (this.tokens < 1) {
        await new Promise((r) => setTimeout(r, ((1 - this.tokens) / this.perSecond) * 1000));
        this.at = this.now();
        this.tokens = 1;
      }
      this.tokens -= 1;
    });
    this.lane = run.catch(() => {});
    return run;
  }
  pause(seconds) {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + seconds * 1000);
  }
}

/** The read relay: one answer per distinct (method, params) while it is fresh, identical in-flight requests sharing
 *  one upstream call, every upstream call paced. */
export class RpcRelay {
  constructor({ upstream, perSecond = 3, fetchFn = fetch, now = Date.now }) {
    this.upstream = upstream;
    this.fetchFn = fetchFn;
    this.now = now;
    this.pacer = new Pacer(perSecond, now);
    this.cache = new Map();
    this.flying = new Map();
    this.upstreamCalls = 0;
  }

  /** Answers for a batch of calls (each {jsonrpc, id, method, params}), in order. Throws {retryAfterS} when the
   *  upstream has asked to wait. */
  async handle(calls) {
    const keyOf = (c) => `${c.method}|${JSON.stringify(c.params ?? [])}`;
    const answers = new Array(calls.length);
    const misses = new Map();
    calls.forEach((c, i) => {
      const k = keyOf(c);
      const hit = this.cache.get(k);
      if (hit !== undefined && hit.until > this.now()) {
        answers[i] = { jsonrpc: "2.0", id: c.id, ...hit.body };
        return;
      }
      if (!misses.has(k)) misses.set(k, { call: c, slots: [] });
      misses.get(k).slots.push(i);
    });
    const waits = [];
    const toSend = [];
    for (const [k, m] of misses) {
      const inFlight = this.flying.get(k);
      if (inFlight !== undefined)
        waits.push(
          inFlight.then((body) => m.slots.forEach((i) => (answers[i] = { jsonrpc: "2.0", id: calls[i].id, ...body }))),
        );
      else toSend.push([k, m]);
    }
    if (toSend.length > 0) {
      const sent = this.send(toSend.map(([, m]) => m.call));
      toSend.forEach(([k, m], j) => {
        const p = sent.then((bodies) => bodies[j]);
        this.flying.set(k, p);
        const done = p.then((body) => {
          this.flying.delete(k);
          const ttl = ttlFor(m.call.method, m.call.params ?? []);
          if (ttl > 0) this.remember(k, body, ttl);
          m.slots.forEach((i) => (answers[i] = { jsonrpc: "2.0", id: calls[i].id, ...body }));
        });
        done.catch(() => this.flying.delete(k));
        waits.push(done);
      });
    }
    await Promise.all(waits);
    return answers;
  }

  remember(key, body, ttl) {
    if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { body, until: this.now() + ttl });
  }

  /** One upstream request for `calls` (a batch when there are several); the bodies without ids, in order. */
  async send(calls) {
    await this.pacer.turn();
    this.upstreamCalls += 1;
    const payload = calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, method: c.method, params: c.params ?? [] }));
    const res = await this.fetchFn(this.upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload.length === 1 ? payload[0] : payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 || res.status === 403 || res.status === 503) {
      const said = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const wait = Number.isNaN(said) || said <= 0 ? (res.status === 503 ? 5 : 30) : Math.min(said, 300);
      this.pacer.pause(wait);
      throw Object.assign(new Error(`upstream said ${res.status}`), { retryAfterS: wait });
    }
    if (!res.ok) throw Object.assign(new Error(`upstream HTTP ${res.status}`), { retryAfterS: 3 });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      this.pacer.pause(10);
      throw Object.assign(new Error("upstream sent no JSON"), { retryAfterS: 10 });
    }
    const list = Array.isArray(json) ? json : [json];
    return payload.map((p) => {
      const r = list.find((x) => x.id === p.id);
      if (r === undefined) return { error: { code: -32603, message: "the node gave no answer to this call" } };
      const { id: _id, jsonrpc: _v, ...rest } = r;
      return rest;
    });
  }
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function makeServer(cfg) {
  const relay = new RpcRelay({ upstream: cfg.rpcUpstream, perSecond: cfg.rpcPerSecond });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://origin");
      const path = url.pathname;
      if (path === "/health")
        return json(res, 200, { ok: true, upstreamCalls: relay.upstreamCalls, cached: relay.cache.size });

      if (req.method === "GET" && path.startsWith("/files/")) return await files(cfg, path, res);

      if (path === "/rpc") {
        if (req.method !== "POST") return json(res, 405, { error: "POST a JSON-RPC call or batch" });
        if (!same(req.headers["x-daruma-origin"], cfg.secret)) return json(res, 401, { error: "not for you" });
        const text = await body(req);
        if (text === null) return json(res, 413, { error: "body too large" });
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          return json(res, 400, { error: "not JSON" });
        }
        const batch = Array.isArray(parsed);
        const calls = batch ? parsed : [parsed];
        if (calls.length === 0 || calls.length > 16) return json(res, 400, { error: "a batch of 1 to 16 calls" });
        for (const c of calls) {
          if (c === null || typeof c !== "object" || typeof c.method !== "string" || !READ_METHODS.has(c.method))
            return json(res, 403, { error: `only reads are relayed: ${[...READ_METHODS].join(", ")}` });
          if (c.params !== undefined && !Array.isArray(c.params))
            return json(res, 400, { error: "params must be an array" });
        }
        try {
          const out = await relay.handle(calls);
          return json(res, 200, batch ? out : out[0]);
        } catch (e) {
          const wait = e.retryAfterS ?? 5;
          return json(
            res,
            429,
            { error: { code: "RPC_BUSY", message: String(e.message) } },
            { "retry-after": String(wait) },
          );
        }
      }

      if (path.startsWith("/gw/")) return await gateway(cfg, req, path.slice(3), url.search, res);
      return json(res, 404, { error: "no such route" });
    } catch (e) {
      return json(res, 500, { error: String(e?.message ?? e) });
    }
  });
  server.relay = relay;
  return server;
}

const NAME = /^[A-Za-z0-9._-]{1,80}$/;

/** A record day file as the agent has written it so far, cut after its last whole line: the agent appends while this
 *  serves, and a half-written line would fail the reader's verification. */
async function wholeLines(path) {
  const data = await readFile(path);
  const end = data.lastIndexOf(0x0a);
  return end < 0 ? data.subarray(0, 0) : data.subarray(0, end + 1);
}

async function files(cfg, path, res) {
  const parts = path.split("/").slice(2); // after /files
  const sendFile = async (dir, name, pattern, whole = false) => {
    if (!pattern.test(name)) return json(res, 404, { error: "no such file" });
    try {
      const data = whole ? await wholeLines(join(dir, name)) : await readFile(join(dir, name));
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      return res.end(data);
    } catch {
      return json(res, 404, { error: "no such file" });
    }
  };
  const DAY = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
  if (parts[0] === "record" && parts.length === 1) {
    const names = (await readdir(cfg.recordDir)).filter((f) => DAY.test(f)).sort();
    const list = await Promise.all(
      names.map(async (name) => ({ name, size: (await wholeLines(join(cfg.recordDir, name))).length })),
    );
    return json(res, 200, { files: list });
  }
  if (parts[0] === "record" && parts.length === 2) return sendFile(cfg.recordDir, parts[1], DAY, true);
  if (parts[0] === "deployments" && parts.length === 2)
    return sendFile(cfg.deploymentsDir, parts[1], /^(133|177)\.json$/);
  if (parts[0] === "evidence" && parts.length === 3 && ["view", "gas"].includes(parts[1]) && NAME.test(parts[2]))
    return sendFile(join(cfg.evidenceDir, parts[1]), parts[2], /^[A-Za-z0-9._-]+\.json$/);
  return json(res, 404, { error: "no such file" });
}

async function gateway(cfg, req, path, search, res) {
  const allowed = GATEWAY_ROUTES.some(([m, p]) => m === req.method && p.test(path));
  if (!allowed) return json(res, 404, { error: "no such route" });
  const text = req.method === "POST" ? await body(req) : undefined;
  if (text === null) return json(res, 413, { error: "body too large" });
  const headers = { "content-type": "application/json" };
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  try {
    const up = await fetch(`${cfg.gatewayUrl}${path}${search}`, {
      method: req.method,
      headers,
      ...(text === undefined ? {} : { body: text }),
      signal: AbortSignal.timeout(30_000),
    });
    const out = await up.text();
    res.writeHead(up.status, {
      "content-type": up.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    });
    return res.end(out);
  } catch (e) {
    return json(res, 502, { error: `the gateway did not answer: ${String(e?.message ?? e)}` });
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const secret = process.env.ORIGIN_SECRET;
  if (!secret || secret.length < 24) throw new Error("ORIGIN_SECRET must be set, at least 24 characters");
  const cfg = {
    secret,
    recordDir: process.env.RECORD_DIR ?? "record",
    evidenceDir: process.env.EVIDENCE_DIR ?? "evidence",
    deploymentsDir: process.env.DEPLOYMENTS_DIR ?? "deployments",
    rpcUpstream: process.env.RPC_UPSTREAM ?? "https://testnet.hsk.xyz",
    gatewayUrl: (process.env.GATEWAY_URL ?? "http://127.0.0.1:15888").replace(/\/$/, ""),
    rpcPerSecond: Number(process.env.RPC_PER_SECOND ?? 3),
  };
  const port = Number(process.env.ORIGIN_PORT ?? 15900);
  makeServer(cfg).listen(port, "127.0.0.1", () => console.log(JSON.stringify({ origin: "listening", port })));
}
