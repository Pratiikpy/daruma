// One owner's rule's cost (X6, PRD T9): its fills against the vault's reference price and against one swap, gas
// included, read from the chain for the rule the gateway keeps under that id (never terms the caller sends).
import type { NextRequest } from "next/server";
import { toJson } from "../../../../lib/controls/wire";
import { costRows } from "../../../../lib/rules/cost";
import { listedRule } from "../../../../lib/rules/view";
import { fetchRules, readRuleFacts, RuleUnavailable } from "../../../../server/rules";
import { readRuleCost } from "../../../../server/ruleCost";
import { gatewayFromEnv } from "../../../../server/relay";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const id = req.nextUrl.searchParams.get("rule") ?? "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(id))
    return reply({ error: { code: "INVALID_RULE", message: "rule must be a rule's id: 0x and 64 hex digits" } }, 400);
  const l = live();
  try {
    const [f, listing] = await Promise.all([readRuleFacts(l.client, l.config.vault), fetchRules(gatewayFromEnv())]);
    const found = listedRule(listing, id);
    if (found === null) return reply({ error: { code: "NO_SUCH_RULE", message: "no rule with that id is kept" } }, 404);
    const pool = f.pools.find((p) => p.pool.toLowerCase() === found.rule.pool.toLowerCase());
    if (pool === undefined)
      return reply({ error: { code: "POOL_NOT_LISTED", message: "the rule's pool is not one this vault lists" } }, 409);
    const cost = await readRuleCost(l.client, f.chainId, f.vault, {
      ruleId: found.ruleId,
      pool: pool.pool,
      buy: found.rule.buy,
    });
    if (cost === null) return reply({ ruleId: found.ruleId, filled: false });
    const assetDecimals = pool.assetDecimals;
    return reply({
      ruleId: found.ruleId,
      filled: true,
      rows: costRows(
        cost,
        { symbol: f.quoteSymbol, decimals: f.quoteDecimals },
        { symbol: pool.symbol, decimals: assetDecimals },
      ),
      fills: cost.fills.map((x) => ({ block: x.block, tx: x.tx })),
      oneSwapBlock: cost.oneSwap.block,
      check: `python -m daruma_core.rules.cost --manifest deployments/${f.chainId}.json --record <record> --rule ${found.ruleId}`,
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
