// What the owner has queued and the vault has not applied yet, read from the chain at the latest block, with the call
// that applies or cancels each one (PRD C5').
import { queuedChanges } from "../../../../lib/controls/queued";
import { toJson } from "../../../../lib/controls/wire";
import { readControlFacts } from "../../../../server/controls";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

async function handleGET(req: Request): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  const l = live();
  try {
    const f = await readControlFacts(l.client, l.config.vault);
    const queued = queuedChanges({ now: f.blockTime, mandate: f.mandate, ...f.pending }, f.vault);
    return new Response(
      toJson({
        block: f.block,
        now: f.blockTime,
        owner: f.owner,
        guardian: f.guardian,
        chainId: f.chainId,
        quoteDecimals: f.quoteDecimals,
        quoteSymbol: f.quoteSymbol,
        queued,
      }),
      { headers },
    );
  } catch (e) {
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy, headers as Record<string, string>);
    return new Response(
      toJson({ error: { code: "CHAIN_UNAVAILABLE", message: (e as Error).message.split("\n")[0] } }),
      {
        status: 503,
        headers,
      },
    );
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
