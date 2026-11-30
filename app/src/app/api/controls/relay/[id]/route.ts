// Where a relayed signature stands: planned, sent, included, or refused with the vault's reason.
import type { Hex } from "viem";
import { toJson } from "../../../../../lib/controls/wire";
import { gatewayFromEnv, relayStatus } from "../../../../../server/relay";
import { limited } from "../../../../../server/limit";
import { labelled } from "../../../../../server/mode";

export const dynamic = "force-dynamic";

async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const slow = limited(req, "status");
  if (slow !== null) return slow;
  const { id } = await ctx.params;
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(id)) {
    return new Response(toJson({ error: { code: "INVALID_PARAMS", message: "an intent id is 32 bytes of hex" } }), {
      status: 400,
      headers,
    });
  }
  try {
    const s = await relayStatus(gatewayFromEnv(), id as Hex);
    // not (yet) in the gateway's journal: said as such, so the card can tell "never received" from "still going"
    return new Response(toJson(s ?? { state: "NOT_FOUND", reason: null, txHash: null }), { headers });
  } catch (e) {
    return new Response(toJson({ error: { code: "RELAY_UNAVAILABLE", message: (e as Error).message } }), {
      status: 503,
      headers,
    });
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
