// What the agent is doing, step by step (PRD C7, F46): from the signed record and the gateway's journal. A read.
import { toJson } from "../../../lib/controls/wire";
import { limited } from "../../../server/limit";
import { gatewayFromEnv } from "../../../server/relay";
import { readTrace } from "../../../server/trace";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

async function handleGET(req: Request): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  return new Response(toJson(await readTrace(gatewayFromEnv())), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
