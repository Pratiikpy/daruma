// Daruma's read-only relay to HSK Chain (PRD V5a): one choice among the RPCs the proof screen's verifier can use, for a
// visitor whose network the public RPC is refusing, and the default on paper mode's copy. It takes a JSON-RPC batch in
// the query string (GET) or as a JSON body (POST, for a batch too long for a URL: the attack panel's overrides carry
// bytecode), passes only reading methods either way, bounds the batch and its size, and is rate limited like every
// read. Nothing it relays can change anything.
import type { NextRequest } from "next/server";
import { limited } from "../../../server/limit";
import { cappedFetch, configFromEnv } from "../../../server/live";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

/** The only methods relayed: what verification and the attack panel read. */
const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call", "eth_getLogs"]);
const MAX_BATCH = 8;
const MAX_QUERY = 8_000;
/** A POST body's limit: eleven attack scenarios with their code overrides fit in well under it. */
const MAX_BODY = 256_000;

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
  }
  return null;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const raw = req.nextUrl.searchParams.get("b");
  if (raw === null || raw.length === 0 || raw.length > MAX_QUERY) return refuse("send ?b= with a JSON-RPC batch");
  const batch = parse(raw);
  if (batch === undefined) return refuse("the batch is not JSON");
  return check(batch) ?? relay(batch);
}

async function handlePOST(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json"))
    return refuse("send the batch as application/json");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return refuse(`a body of at most ${MAX_BODY} bytes`, 413);
  const raw = await req.text();
  if (raw.length === 0 || raw.length > MAX_BODY) return refuse(`a body of 1 to ${MAX_BODY} bytes`, 413);
  const batch = parse(raw);
  if (batch === undefined) return refuse("the batch is not JSON");
  return check(batch) ?? relay(batch);
}

async function relay(batch: unknown): Promise<Response> {
  const { rpcUrl } = configFromEnv();
  try {
    const res = await cappedFetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
    });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...(res.headers.get("retry-after") ? { "retry-after": res.headers.get("retry-after") as string } : {}),
      },
    });
  } catch (e) {
    return refuse(`HSK Chain could not be reached: ${(e as Error).message.split("\n")[0]}`, 502);
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args), { body: false });
}

export async function POST(...args: Parameters<typeof handlePOST>): Promise<Response> {
  return labelled(await handlePOST(...args), { body: false });
}
