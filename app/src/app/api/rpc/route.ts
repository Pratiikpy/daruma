// Daruma's read-only relay to HSK Chain (PRD V5a): one choice among the RPCs the proof screen's verifier can use, for a
// visitor whose network the public RPC is refusing. It takes a JSON-RPC batch in the query string (a GET: it changes
// nothing), passes only reading methods, bounds the batch and its size, and is rate limited like every read.
import type { NextRequest } from "next/server";
import { limited } from "../../../server/limit";
import { cappedFetch, configFromEnv } from "../../../server/live";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

/** The only methods relayed: what verification and the attack panel read. */
const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call", "eth_getLogs"]);
const MAX_BATCH = 8;
const MAX_QUERY = 8_000;

const refuse = (message: string, status = 400): Response =>
  new Response(JSON.stringify({ error: { code: "INVALID_PARAMS", message } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const raw = req.nextUrl.searchParams.get("b");
  if (raw === null || raw.length === 0 || raw.length > MAX_QUERY) return refuse("send ?b= with a JSON-RPC batch");
  let batch: unknown;
  try {
    batch = JSON.parse(raw);
  } catch {
    return refuse("the batch is not JSON");
  }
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
