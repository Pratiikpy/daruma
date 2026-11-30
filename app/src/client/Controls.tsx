"use client";
/**
 * The four controls in plain words (PRD C5, C5', C6): the owner writes a setting, gets a proposal card with every number
 * before and after, may adjust any of them, and approves it with their own wallet. A message holding several requests
 * gets a card for each (Z7a): every limits change in one card, each asset or pause its own, and a sentence for any part
 * that cannot be done. Nothing is sent without the owner's wallet, and every refusal comes back as one plain sentence.
 */
import { useEffect, useState, type FormEvent } from "react";
import { getAddress } from "viem";
import { QueuedChanges } from "./QueuedChanges";
import { ProposalCard, type Reading } from "./ProposalCard";
import type { Bilingual, Proposal } from "../lib/controls/proposal";
import { mandateFromWire, stateFromWire } from "../lib/controls/wire";

type Lang = "en" | "ko";

interface Item {
  /** Stable for the reading, so each card keeps its own adjustments and outcome. */
  readonly key: string;
  readonly proposal: Proposal;
}

const T = {
  placeholder: {
    en: "Say a setting: “max 25 a trade”, “be more careful”, “stop trading WBTC”",
    ko: "설정을 말해 주세요: “한 번에 25까지”, “더 조심해”, “WBTC 거래 그만”",
  },
  propose: { en: "Propose", ko: "제안 받기" },
} as const;

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/**
 * `request`, when given, is a setting the conversation read in the owner's words: the panel proposes it at once.
 * `embedded` puts the panel inside the conversation: no card of its own, no title and no input, so there is one place
 * to type.
 */
export function Controls({
  request,
  embedded = false,
  onChanged,
}: {
  /** Words from the conversation, or the limits form's change of named fields (`writeSetParam`) in the page's language. */
  request?: { readonly text?: string; readonly set?: string; readonly lang?: Lang; readonly n: number };
  embedded?: boolean;
  /** Told when a change reached the vault, so a screen showing the vault can read it again. */
  onChanged?: () => void;
} = {}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [got, setGot] = useState<{ reading: Reading; items: Item[]; n: number } | null>(null);
  const [unread, setUnread] = useState<Bilingual | null>(null);
  // bumped after any change the owner makes, so the queued list reads the vault again
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    if (changed > 0) onChanged?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tell once per change, not when the callback is recreated
  }, [changed]);
  const lang: Lang = got?.reading.lang ?? (/[가-힣]/.test(text) ? "ko" : "en");

  async function onPropose(e: FormEvent) {
    e.preventDefault();
    await propose(text);
  }

  // a setting handed over by the conversation is proposed as soon as it arrives
  useEffect(() => {
    if (request?.set !== undefined) {
      void propose("", `set=${encodeURIComponent(request.set)}&lang=${request.lang ?? "en"}`);
    } else if (request?.text !== undefined && request.text.trim().length > 0) {
      setText(request.text);
      void propose(request.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- propose reads only state set here; run once per request
  }, [request?.n]);

  async function propose(text: string, query = `text=${encodeURIComponent(text)}`) {
    if ((text.trim().length === 0 && !query.startsWith("set=")) || busy) return;
    setBusy(true);
    setUnread(null);
    // the cards being replaced go at once: an older proposal must never be approvable while the new one loads
    setGot(null);
    try {
      const res = await fetch(`/api/controls/propose?${query}`, { cache: "no-store" });
      const j = (await res.json()) as Record<string, unknown>;
      const err = j.error as { message?: string; said?: Bilingual } | undefined;
      // the RPC asking to wait is said as it is, with when to try again (Z7b)
      if (!res.ok && err?.said !== undefined) return setUnread(err.said);
      if (!res.ok) throw new Error(err?.message ?? String(res.status));
      const s = j.sign as { chainId: number; vault: string; nonce: string; deadline: string };
      // every card of the reading; a reply without them (an older server) is its one proposal
      const wire = (Array.isArray(j.items) ? (j.items as { proposal: unknown }[]) : [{ proposal: j.proposal }]).map(
        (x) => reviveProposal(x.proposal as Parameters<typeof reviveProposal>[0]),
      );
      const n = Date.now();
      setGot({
        n,
        reading: {
          lang: j.lang as Lang,
          state: stateFromWire(j.state as Record<string, unknown>),
          sign: {
            chainId: s.chainId,
            vault: getAddress(s.vault),
            nonce: BigInt(s.nonce),
            deadline: BigInt(s.deadline),
          },
          owner: getAddress(j.owner as string),
          guardian: typeof j.guardian === "string" ? getAddress(j.guardian) : null,
        },
        items: wire.map((proposal, i) => ({ key: `${n}-${i}`, proposal })),
      });
    } catch (err) {
      setGot(null);
      setUnread(
        bi(
          `I could not read the vault: ${(err as Error).message}. Nothing was sent.`,
          `금고를 읽지 못했습니다: ${(err as Error).message}. 아무것도 보내지 않았습니다.`,
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const dismiss = (key: string) =>
    setGot((g) => (g === null ? g : { ...g, items: g.items.filter((x) => x.key !== key) }));

  return (
    <section className={embedded ? "controls embedded" : "card controls"} aria-labelledby="controls-title">
      <h2 id="controls-title" className={embedded ? "sr-only" : "controls-title"}>
        {lang === "en" ? "Change a setting" : "설정 바꾸기"}
      </h2>
      {!embedded && (
        <form onSubmit={onPropose} className="ask">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={280}
            placeholder={T.placeholder[lang]}
            aria-label={T.placeholder[lang]}
            lang={lang}
          />
          <button type="submit" disabled={busy || text.trim().length === 0}>
            {busy ? "…" : T.propose[lang]}
          </button>
        </form>
      )}

      {got !== null &&
        got.items.map((item, i) =>
          item.proposal.ok ? (
            <ProposalCard
              key={item.key}
              // the first card of an answer takes the focus; the rest follow it in the Tab order
              takeFocus={i === got.items.findIndex((x) => x.proposal.ok)}
              reading={got.reading}
              proposal={item.proposal}
              onChanged={() => setChanged((n) => n + 1)}
              onDismiss={() => dismiss(item.key)}
            />
          ) : (
            <p key={item.key} className="reason" role="status">
              {item.proposal.reason[lang]}
            </p>
          ),
        )}

      {unread !== null && (
        <p className="phase failed" role="status" aria-live="polite">
          <span className="seal" aria-hidden="true">
            ✕
          </span>
          {unread[lang]}
        </p>
      )}

      <QueuedChanges lang={lang} refresh={changed} />
    </section>
  );
}

/** A proposal from the wire: the mandate in a route back to bigints. */
function reviveProposal(
  p: Proposal & { route?: { mandate?: Record<string, unknown>; minLiquidity?: string } },
): Proposal {
  if (!p.ok) return p;
  const route = p.route as unknown as Record<string, unknown>;
  const revived = {
    ...route,
    ...(route.mandate ? { mandate: mandateFromWire(route.mandate as Record<string, unknown>) } : {}),
    ...(route.minLiquidity !== undefined ? { minLiquidity: BigInt(route.minLiquidity as string) } : {}),
  };
  const big = new Set(["expiry", "maxTradeQuote", "dailyNotionalQuote", "dailyCostQuote"]);
  return {
    ...p,
    route: revived as Proposal extends { route: infer R } ? R : never,
    changes: p.changes.map((c) =>
      big.has(c.field) ? { ...c, from: BigInt(c.from as unknown as string), to: BigInt(c.to as unknown as string) } : c,
    ),
  };
}
