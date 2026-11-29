// A setting in plain words to a proposal card (PRD C5, C5'): parsed with no model, proposed against the vault as read at
// the latest block. A read: nothing changes here (so it is a GET, and needs no signature); the owner's wallet makes the
// change.
import type { NextRequest } from "next/server";
import { parseAll } from "../../../../lib/controls/parse";
import { mandateProposal, proposeAll } from "../../../../lib/controls/proposal";
import { readSetParam } from "../../../../lib/limits/form";
import { walletCall } from "../../../../lib/controls/calls";
import { toJson } from "../../../../lib/controls/wire";
import { readControlFacts } from "../../../../server/controls";
import { MAX_SIGNATURE_LIFE_S } from "../../../../server/relay";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** A signature asked for now stays valid for this long: time to read the card and sign on a phone. */
const SIGN_WINDOW_S = 15 * 60;

const FORM_TITLE = { en: "Change the limits from the form", ko: "양식으로 한도 변경" };

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  const text = req.nextUrl.searchParams.get("text");
  const set = req.nextUrl.searchParams.get("set");
  // either words to read, or the limits form's change of named fields
  const fromForm = set === null ? null : readSetParam(set);
  if (fromForm !== null && !fromForm.ok) {
    return reply({ error: { code: "INVALID_PARAMS", message: fromForm.why } }, 400);
  }
  if (fromForm === null && (text === null || text.length === 0 || text.length > 280)) {
    return reply({ error: { code: "INVALID_PARAMS", message: "send ?text= of 1 to 280 characters, or ?set=" } }, 400);
  }
  const l = live();
  const f = await readControlFacts(l.client, l.config.vault).catch((e: unknown) => e as Error);
  if (f instanceof Error) {
    const busy = busyAnswer(f);
    if (busy !== null) return busyResponse(busy);
    return reply({ error: { code: "CHAIN_UNAVAILABLE", message: f.message.split("\n")[0] } }, 503);
  }
  const lang =
    fromForm !== null
      ? req.nextUrl.searchParams.get("lang") === "ko"
        ? "ko"
        : "en"
      : /[가-힣]/.test(text ?? "")
        ? "ko"
        : "en";
  // every request in the message (Z7a): the limits merged into one card, each asset or pause its own, and each part
  // not read said; `intent`, `proposal` and `call` stay the first, as before, for readers of one
  const requests = fromForm !== null ? null : parseAll(text ?? "");
  const proposals =
    fromForm !== null || requests === null
      ? [mandateProposal(f, fromForm?.patch ?? {}, FORM_TITLE, [])]
      : proposeAll(requests, f);
  const intent = requests?.[0]?.intent ?? null;
  const proposal = proposals[0] ?? mandateProposal(f, {}, FORM_TITLE, []);
  const deadline = BigInt(f.blockTime + Math.min(SIGN_WINDOW_S, MAX_SIGNATURE_LIFE_S));
  return reply({
    lang,
    intent,
    proposal,
    call: proposal.ok ? walletCall(proposal.route, f.vault) : null,
    items: proposals.map((p, i) => ({
      text: requests?.[i]?.text ?? null,
      proposal: p,
      call: p.ok ? walletCall(p.route, f.vault) : null,
    })),
    sign: { chainId: f.chainId, vault: f.vault, nonce: f.sigNonce, deadline },
    owner: f.owner,
    guardian: f.guardian,
    block: f.block,
    state: {
      mandate: f.mandate,
      nav: f.nav,
      quoteDecimals: f.quoteDecimals,
      quoteSymbol: f.quoteSymbol,
      assets: f.assets,
      loosenDelay: f.loosenDelay,
      queued: f.queued,
      entriesPaused: f.entriesPaused,
    },
  });
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
