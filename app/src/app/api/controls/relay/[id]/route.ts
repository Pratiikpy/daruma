// Where a relayed signature stands: planned, sent, included, or refused with the vault's reason.
import type { Hex } from "viem";
import { toJson } from "../../../../../lib/controls/wire";
import { gatewayFromEnv, relayStatus } from "../../../../../server/relay";
import { limited } from "../../../../../server/limit";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const slow = limited(req);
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
    return new Response(toJson(await relayStatus(gatewayFromEnv(), id as Hex)), { headers });
  } catch (e) {
    return new Response(toJson({ error: { code: "RELAY_UNAVAILABLE", message: (e as Error).message } }), {
      status: 503,
      headers,
    });
  }
}
