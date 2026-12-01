// The owner's signed rule, checked and handed to the gateway to keep for the agent (HUMAN 14). The signature is the owner's
// authority; this route adds none of its own and holds no key.
import { NextRequest } from "next/server";
import type { Hex } from "viem";
import { toJson } from "../../../../lib/controls/wire";
import { ruleFromWire } from "../../../../lib/rules/wire";
import { checkRuleSigned, readRuleFacts, RuleRefused, RuleUnavailable, storeRule } from "../../../../server/rules";
import { gatewayFromEnv } from "../../../../server/relay";
import { BodyTooLarge, readJson } from "../../../../server/body";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** A rule, a signature (an ERC-1271 wallet's at most 1 KB) and the owner's words fit well inside this. */
const MAX_BODY = 8_192;
const MAX_TEXT = 500;

async function handlePOST(req: NextRequest): Promise<Response> {
  let body: Record<string, unknown> | null;
  try {
    const parsed = await readJson(req, MAX_BODY);
    body =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
  } catch (e) {
    if (e instanceof BodyTooLarge) return reply({ error: { code: "PAYLOAD_TOO_LARGE", message: e.message } }, 413);
    throw e;
  }
  let rule, signature: Hex, text: string;
  try {
    if (body === null) throw new Error("send { rule, signature, text }");
    rule = ruleFromWire(body.rule);
    if (typeof body.signature !== "string" || !/^0x([0-9a-fA-F]{2}){65,1024}$/.test(body.signature)) {
      throw new Error("signature is not a hex signature");
    }
    signature = body.signature as Hex;
    if (typeof body.text !== "string" || body.text.length > MAX_TEXT)
      throw new Error("text is the owner's words, up to 500 characters");
    text = body.text;
  } catch (e) {
    return reply({ error: { code: "INVALID_PARAMS", message: (e as Error).message } }, 400);
  }
  // counted only now: a malformed request costs no chain read and must not spend the owner's allowance
  const slow = limited(req, "relay");
  if (slow !== null) return slow;
  const l = live();
  try {
    const f = await readRuleFacts(l.client, l.config.vault);
    await checkRuleSigned(l.client, f, rule, signature);
    const kept = await storeRule(gatewayFromEnv(), rule, signature, text);
    return reply({ ruleId: kept.ruleId, stored: true });
  } catch (e) {
    if (e instanceof RuleRefused) return reply({ error: { code: "REFUSED", message: e.message, said: e.said } }, 422);
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    if (e instanceof RuleUnavailable)
      return reply({ error: { code: "RELAY_UNAVAILABLE", message: e.message, said: e.said } }, 503);
    return reply(
      {
        error: {
          code: "CHAIN_UNAVAILABLE",
          message: (e as Error).message.split("\n")[0],
          said: {
            en: "I could not ask the vault just now, so nothing was kept. Try again.",
            ko: "지금 금고에 물어보지 못해 아무것도 보관하지 않았습니다. 다시 시도해 주세요.",
          },
        },
      },
      503,
    );
  }
}

export async function POST(...args: Parameters<typeof handlePOST>): Promise<Response> {
  return labelled(await handlePOST(...args));
}
