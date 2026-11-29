// A question in plain words to an answer read from the chain this turn (PRD C3, C4): every line with its source, a
// receipt, and the number checker and the narration screen run before the reply leaves. A read: nothing changes.
import type { NextRequest } from "next/server";
import { buildCard } from "../../../lib/card";
import { answer, route } from "../../../lib/answer/ask";
import { finalize } from "../../../lib/answer/reply";
import { toJson } from "../../../lib/controls/wire";
import { readActivity } from "../../../server/activity";
import { readWhyFacts } from "../../../server/why";
import { readHistory } from "../../../server/history";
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

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const q = req.nextUrl.searchParams.get("q");
  if (q === null || q.trim().length === 0 || q.length > 280) {
    return reply({ error: { code: "INVALID_PARAMS", message: "send ?q= of 1 to 280 characters" } }, 400);
  }
  const l = live();
  try {
    // one block for every read of the turn, so the answer and its receipt describe one state of the chain
    const block = await l.client.getBlockNumber();
    const [card, vault] = await Promise.all([
      readCardFacts(l.client, l.config.vault, block),
      readControlFacts(l.client, l.config.vault, block),
    ]);
    const kind = route(q);
    const activity =
      kind === "activity"
        ? await readActivity({
            client: l.client,
            card,
            ...(process.env.DARUMA_RECORD_DIR ? { recordDir: process.env.DARUMA_RECORD_DIR } : {}),
            ...(process.env.DARUMA_RECORD_KEY ? { recordKey: process.env.DARUMA_RECORD_KEY } : {}),
            gateway: gatewayFromEnv(),
          })
        : null;
    const why = kind === "why" ? await readWhyFacts(l.client, card) : undefined;
    const history = kind === "chart" ? await readHistory(l.client, card) : undefined;
    const a = answer(q, {
      card,
      built: buildCard(card),
      vault,
      activity,
      ...(why === undefined ? {} : { why }),
      ...(history === undefined ? {} : { history }),
    });
    const r = finalize(a, card.quoteDecimals);
    return reply({ lang: /[가-힣]/.test(q) ? "ko" : "en", block, ...r });
  } catch (e) {
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    return reply(
      {
        error: {
          code: "CHAIN_UNAVAILABLE",
          message: "I could not reach HSK Chain, so I have nothing read to answer from. Nothing was sent.",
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
