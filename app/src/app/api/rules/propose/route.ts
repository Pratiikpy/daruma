// A rule in plain words to a rule card (HUMAN 14): parsed with no model, built against the vault's pools as read at the
// latest block, with the exact terms the owner signs and the rule epoch the signature must name. A read: nothing is kept
// here (so it is a GET, and needs no signature); the owner's wallet signs, and `/api/rules/relay` keeps it.
import { randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { buildRule } from "../../../../lib/rules/build";
import { parseRule } from "../../../../lib/rules/parse";
import { ruleToWire } from "../../../../lib/rules/wire";
import { toJson } from "../../../../lib/controls/wire";
import { readRuleFacts } from "../../../../server/rules";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const NOT_A_RULE = {
  en: "I did not read that as a rule. Say what to buy or sell and at what price, for example “buy 20 USDT of WHSK under 0.015”.",
  ko: "규칙으로 읽지 못했습니다. 무엇을 얼마에 사고 팔지 말해 주세요. 예: “WHSK를 0.015 이하에서 20 USDT 매수”.",
};

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const text = req.nextUrl.searchParams.get("text");
  if (text === null || text.trim().length === 0 || text.length > 280) {
    return reply({ error: { code: "INVALID_PARAMS", message: "send ?text= of 1 to 280 characters" } }, 400);
  }
  const lang = /[가-힣]/.test(text) ? "ko" : "en";
  const read = parseRule(text);
  if (read.kind === "none") return reply({ lang, ok: false, reason: NOT_A_RULE });
  if (read.kind === "refused") return reply({ lang, ok: false, reason: read.reason });
  const l = live();
  try {
    const f = await readRuleFacts(l.client, l.config.vault);
    const salt = BigInt(`0x${randomBytes(16).toString("hex")}`);
    const built = buildRule(read.draft, f, salt);
    if (!built.ok) return reply({ lang, ok: false, reason: built.reason });
    return reply({
      lang,
      ok: true,
      card: {
        title: built.described.title,
        words: built.described.words,
        rows: built.now === null ? built.described.rows : [...built.described.rows, built.now],
        notes: built.notes,
        side: built.rule.buy ? "buy" : "sell",
        rule: ruleToWire(built.rule),
        text: read.draft.text,
      },
      sign: { chainId: f.chainId, vault: f.vault, epoch: f.epoch },
      owner: f.owner,
      guardian: f.guardian,
      quote: { symbol: f.quoteSymbol, decimals: f.quoteDecimals },
    });
  } catch (e) {
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    return reply({ error: { code: "CHAIN_UNAVAILABLE", message: (e as Error).message.split("\n")[0] } }, 503);
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
