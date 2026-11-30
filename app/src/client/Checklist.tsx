"use client";
/**
 * The first-run checklist on the empty chat (PRODUCT 4.2): each step's state and why, read from the vault through the
 * page's live stream, and the wallet's account read without asking for one (`eth_accounts`).
 */
import { useEffect, useState } from "react";
import { checklist, type StepState } from "../lib/chat/checklist";
import type { Lang } from "../lib/i18n";
import { useLive } from "./LiveProvider";
import { provider } from "./wallet";

const MARK: Readonly<Record<StepState, { glyph: string; word: { en: string; ko: string } }>> = {
  done: { glyph: "✓", word: { en: "done", ko: "완료" } },
  waiting: { glyph: "○", word: { en: "waiting", ko: "대기" } },
  attention: { glyph: "!", word: { en: "needs attention", ko: "확인 필요" } },
};

export function Checklist({ lang }: { lang: Lang }) {
  const { card } = useLive();
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    const p = provider();
    if (p === null) return;
    // read, never ask: a wallet that is not connected to this page returns no account
    void p
      .request({ method: "eth_accounts" })
      .then((a) => setAccount(Array.isArray(a) && typeof a[0] === "string" ? a[0] : null))
      .catch(() => setAccount(null));
  }, []);
  if (card === null) return null;
  const s = card.strip;
  const steps = checklist({
    account,
    mode: card.mode,
    chainId: card.chainId,
    owner: s.roles.owner,
    now: card.blockTime,
    mandateExpiry: s.expiry,
    equity: BigInt(card.equityAtPool),
    quoteSymbol: card.quoteSymbol,
    agent: s.roles.agent,
    agentExpiry: s.roles.agentExpiry,
    lastHeartbeat: card.lastHeartbeat,
    heartbeatTimeout: s.heartbeatTimeout,
  });
  return (
    <ol className="checklist" aria-label={lang === "en" ? "Getting started" : "시작하기"}>
      {steps.map((x) => (
        <li key={x.key} className={x.state}>
          <span className="mark" aria-hidden="true">
            {MARK[x.state].glyph}
          </span>
          <span>
            <strong>{x.name[lang]}</strong> <span className="state">({MARK[x.state].word[lang]})</span>
            <span className="dm-source block">{x.why[lang]}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
