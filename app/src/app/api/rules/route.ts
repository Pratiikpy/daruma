// The owner's rules (HUMAN 14): what the gateway keeps for the agent, each joined with what the vault counts for it, in the
// words it was signed in, with its state. A read from the gateway (with the relay token, which may list rules and
// nothing else) and the chain at the latest block.
import type { NextRequest } from "next/server";
import { toJson } from "../../../lib/controls/wire";
import { ruleItems } from "../../../lib/rules/view";
import { fetchRules, readRuleFacts, RuleUnavailable } from "../../../server/rules";
import { gatewayFromEnv } from "../../../server/relay";
import { live } from "../../../server/live";
import { limited } from "../../../server/limit";
import { busyAnswer, busyResponse } from "../../../server/busy";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const l = live();
  try {
    const [f, listing] = await Promise.all([readRuleFacts(l.client, l.config.vault), fetchRules(gatewayFromEnv())]);
    return reply({
      now: f.now,
      chainId: f.chainId,
      vault: f.vault,
      owner: f.owner,
      guardian: f.guardian,
      epoch: f.epoch,
      quoteSymbol: f.quoteSymbol,
      quoteDecimals: f.quoteDecimals,
      rules: ruleItems(listing, f),
    });
  } catch (e) {
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    if (e instanceof RuleUnavailable)
      return reply({ error: { code: "RELAY_UNAVAILABLE", message: e.message, said: e.said } }, 503);
    return reply({ error: { code: "CHAIN_UNAVAILABLE", message: (e as Error).message.split("\n")[0] } }, 503);
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
