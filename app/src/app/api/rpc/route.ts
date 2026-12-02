// Daruma's read-only relay to HSK Chain (PRD V5a): one choice among the RPCs the proof screen's verifier can use, for a
// visitor whose network the public RPC is refusing, and the default on paper mode's copy. It takes a JSON-RPC batch in
// the query string (GET) or as a JSON body (POST, for a batch too long for a URL: the attack panel's overrides carry
// bytecode), passes only reading methods either way, bounds the batch and its size, and is rate limited like every
// read. Nothing it relays can change anything.
import type { NextRequest } from "next/server";
import { limited } from "../../../server/limit";
import { configFromEnv, pacedFetch, RpcBusyError } from "../../../server/live";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

/** The only methods relayed: what verification and the attack panel read. */
const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call", "eth_getLogs"]);
const MAX_BATCH = 8;
const MAX_QUERY = 8_000;
/** A POST body's limit, in bytes: eleven attack scenarios with their code overrides fit in well under it. */
const MAX_BODY = 256_000;
/** The widest `eth_getLogs` relayed, in blocks: the verifier reads in chunks of 5,000 (`lib/verify/run.ts`). */
const MAX_LOG_SPAN = 10_000n;
/** How long the chain may take, and the most it may send back. */
const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_ANSWER = 4_000_000;
const HEX = /^0x[0-9a-fA-F]{1,16}$/;
/** An `eth_call` may ask for at most one block's gas, and override at most this many accounts: the attack panel's
 *  scenarios override a few (`lib/attacks.ts`), and a relay open to anyone should not run arbitrary heavy code on the
 *  public RPC it shares (independent audit, 2026-12-02). */
const MAX_CALL_GAS = 30_000_000n;
const MAX_OVERRIDDEN_ACCOUNTS = 16;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const refuse = (message: string, status = 400): Response =>
  new Response(JSON.stringify({ error: { code: "INVALID_PARAMS", message } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** The batch checked: 1 to MAX_BATCH JSON-RPC 2.0 calls, each a reading method. A refusal, or null when it passes. */
function check(batch: unknown): Response | null {
  if (!Array.isArray(batch) || batch.length === 0 || batch.length > MAX_BATCH)
    return refuse(`a batch of 1 to ${MAX_BATCH} calls`);
  for (const c of batch as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }[]) {
    if (
      c === null ||
      typeof c !== "object" ||
      c.jsonrpc !== "2.0" ||
      typeof c.id !== "number" ||
      !Array.isArray(c.params)
    )
      return refuse("each call must be a JSON-RPC 2.0 call with a numeric id and params");
    if (typeof c.method !== "string" || !READS.has(c.method))
      return refuse(`only reads are relayed: ${[...READS].join(", ")}`, 403);
    if (c.method === "eth_call") {
      const call = c.params[0] as { gas?: unknown } | undefined;
      if (call === undefined || call === null || typeof call !== "object")
        return refuse("eth_call needs a call object");
      if (
        call.gas !== undefined &&
        (typeof call.gas !== "string" || !HEX.test(call.gas) || BigInt(call.gas) > MAX_CALL_GAS)
      )
        return refuse(`an eth_call may ask for at most ${MAX_CALL_GAS} gas`);
      const state = c.params[2];
      if (state !== undefined && state !== null) {
        if (typeof state !== "object" || Array.isArray(state))
          return refuse("eth_call's state overrides must be an object");
        if (Object.keys(state).length > MAX_OVERRIDDEN_ACCOUNTS)
          return refuse(`an eth_call may override at most ${MAX_OVERRIDDEN_ACCOUNTS} accounts`);
      }
    }
    if (c.method === "eth_getLogs") {
      const f = c.params[0] as { address?: unknown; fromBlock?: unknown; toBlock?: unknown } | undefined;
      if (
        f === undefined ||
        typeof f.address !== "string" ||
        !ADDRESS.test(f.address) ||
        typeof f.fromBlock !== "string" ||
        !HEX.test(f.fromBlock) ||
        typeof f.toBlock !== "string" ||
        !HEX.test(f.toBlock)
      )
        return refuse("eth_getLogs needs one contract address and numbered fromBlock and toBlock");
      const span = BigInt(f.toBlock) - BigInt(f.fromBlock);
      if (span < 0n || span > MAX_LOG_SPAN) return refuse(`eth_getLogs may span at most ${MAX_LOG_SPAN} blocks`);
    }
  }
  return null;
}

/** The body read up to MAX_BODY bytes and no further, whatever its declared length; null when it is longer. */
async function bounded(req: Request): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req, "chain");
  if (slow !== null) return slow;
  const raw = req.nextUrl.searchParams.get("b");
  if (raw === null || raw.length === 0 || raw.length > MAX_QUERY) return refuse("send ?b= with a JSON-RPC batch");
  const batch = parse(raw);
  if (batch === undefined) return refuse("the batch is not JSON");
  return check(batch) ?? charged(req, batch) ?? relay(batch);
}

/** The rest of the batch's cost, one token for each call after the first (taken before it was read). */
function charged(req: Request, batch: unknown): Response | null {
  const n = Array.isArray(batch) ? batch.length : 1;
  return n > 1 ? limited(req, "chain", n - 1) : null;
}

async function handlePOST(req: NextRequest): Promise<Response> {
  const slow = limited(req, "chain");
  if (slow !== null) return slow;
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json"))
    return refuse("send the batch as application/json");
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > MAX_BODY))
    return refuse(`a body of at most ${MAX_BODY} bytes`, 413);
  // counted as it arrives: a body sent without a length, or with a false one, is cut off at the limit
  const raw = await bounded(req);
  if (raw === null || raw.length === 0) return refuse(`a body of 1 to ${MAX_BODY} bytes`, 413);
  const batch = parse(raw);
  if (batch === undefined) return refuse("the batch is not JSON");
  return check(batch) ?? charged(req, batch) ?? relay(batch);
}

/**
 * The relay shares the server's pause on HSK Chain's RPC (`pacedFetch`): once the RPC has asked this host to wait, a
 * visitor's batch is answered here with the time left and nothing is sent upstream. A stranger relaying in a loop then
 * cannot prolong a limit the keeper and the agent also live under (F7 security review, H1).
 */
const relayFetch = pacedFetch;

async function relay(batch: unknown): Promise<Response> {
  const { rpcUrl } = configFromEnv();
  try {
    const res = await relayFetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const text = await res.text();
    if (text.length > MAX_ANSWER) return refuse("HSK Chain's answer was too large to relay", 502);
    return new Response(text, {
      status: res.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(res.headers.get("retry-after") ? { "retry-after": res.headers.get("retry-after") as string } : {}),
      },
    });
  } catch (e) {
    if (e instanceof RpcBusyError) {
      const wait = Math.max(1, Math.ceil((e.until - Date.now()) / 1_000));
      return new Response(
        JSON.stringify({ error: "HSK Chain's public RPC asked this site to wait", retryAfter: wait }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": String(wait), "cache-control": "no-store" },
        },
      );
    }
    // the node's own error is not echoed: its address may carry a key
    const timedOut = (e as Error).name === "TimeoutError";
    return refuse(timedOut ? "HSK Chain did not answer in time" : "HSK Chain could not be reached", 502);
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args), { body: false });
}

export async function POST(...args: Parameters<typeof handlePOST>): Promise<Response> {
  return labelled(await handlePOST(...args), { body: false });
}
