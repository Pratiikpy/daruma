// What it may say (PRD V7; PRODUCT 4.7 item 7): a sentence an agent might tell its owner, screened against what the
// chain and the signed record show now, exactly as every chat reply is: each figure must be one the turn computed, no
// trade may be claimed that is not on chain, no forecast, no advice, no certainty over a pending trade, and an account
// of the day may not leave out a refusal. A read: nothing changes.
import type { NextRequest } from "next/server";
import { buildCard } from "../../../lib/card";
import { answer, route } from "../../../lib/answer/ask";
import { screen } from "../../../lib/answer/screen";
import type { Known } from "../../../lib/answer/numbers";
import { toJson } from "../../../lib/controls/wire";
import { readActivity } from "../../../server/activity";
import { readCardFacts } from "../../../server/read";
import { readControlFacts } from "../../../server/controls";
import { gatewayFromEnv } from "../../../server/relay";
import { limited } from "../../../server/limit";
import { live } from "../../../server/live";
import { busyAnswer, busyResponse } from "../../../server/busy";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** The questions whose answers hold every value a sentence about the vault may be grounded in. */
const GROUNDS = ["status", "what am I holding", "how am I doing", "what are my limits", "what did you do today"];

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const text = req.nextUrl.searchParams.get("text");
  if (text === null || text.trim().length === 0 || text.length > 280)
    return reply({ error: { code: "INVALID_PARAMS", message: "send ?text= of 1 to 280 characters" } }, 400);
  const l = live();
  try {
    const block = await l.client.getBlockNumber();
    const [card, vault] = await Promise.all([
      readCardFacts(l.client, l.config.vault, block),
      readControlFacts(l.client, l.config.vault, block),
    ]);
    const activity = await readActivity({
      client: l.client,
      card,
      ...(process.env.DARUMA_RECORD_DIR ? { recordDir: process.env.DARUMA_RECORD_DIR } : {}),
      ...(process.env.DARUMA_RECORD_KEY ? { recordKey: process.env.DARUMA_RECORD_KEY } : {}),
      gateway: gatewayFromEnv(),
    });
    const turn = { card, built: buildCard(card), vault, activity };
    const known: Known[] = GROUNDS.flatMap((q) => answer(q, turn).known);
    // as in a chat reply: an account of what happened must not drop a refusal; a sentence about holdings need not
    const about = route(text);
    const screened = screen(text, known, about === "activity" ? activity : { ...activity, refusals: [] });
    return reply({
      block,
      lang: /[가-힣]/.test(text) ? "ko" : "en",
      ok: screened.ok,
      violations: screened.ok ? [] : screened.violations,
      grounded: screened.ok ? screened.checked.map((c) => c.written.quote) : [],
      known: known.length,
    });
  } catch (e) {
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    return reply(
      {
        error: {
          code: "CHAIN_UNAVAILABLE",
          message: "I could not reach HSK Chain, so there is nothing read to check the sentence against.",
          detail: (e as Error).message.split("\n")[0],
        },
      },
      503,
    );
  }
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
