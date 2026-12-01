"use client";
/**
 * One rule card (HUMAN 14): the rule in plain, exact words and numbers (side, asset, total, price limit, pieces, end date),
 * every default that was applied, and one button, "Sign this rule". The owner's wallet signs the EIP-712 `Rule` at the
 * vault's current rule epoch; the signature goes to `/api/rules/relay`, which checks it is the vault owner's and hands
 * the rule to the gateway for the agent. The card never trades: it keeps a wish the vault enforces on every fill, and
 * every failure comes back as one plain sentence. A rule that was signed but not kept (the gateway was away) is sent again
 * with the same signature, so the owner is not asked twice.
 */
import { useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import type { Bilingual, Lang } from "../lib/i18n";
import type { Row } from "../lib/rules/describe";
import { RULES_CHANGED } from "../lib/rules/events";
import { ruleFromWire, type RuleWire } from "../lib/rules/wire";
import { ruleTypedData } from "../lib/rules/typed";
import { toJson } from "../lib/controls/wire";
import { connect, failure, NO_WALLET, ownerOnly, provider } from "./wallet";

/** What `/api/rules/propose` sends for a rule it could build. */
export interface RuleCardData {
  readonly title: Bilingual;
  readonly words: Bilingual;
  readonly rows: readonly Row[];
  readonly notes: readonly Bilingual[];
  readonly side: "buy" | "sell";
  readonly rule: RuleWire;
  readonly text: string;
}

export interface RuleReading {
  readonly lang: Lang;
  readonly chainId: number;
  readonly vault: Address;
  readonly epoch: bigint;
  readonly owner: Address;
  readonly quote: { readonly symbol: string; readonly decimals: number };
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly what: Bilingual }
  | { readonly kind: "done"; readonly ruleId: Hex }
  /** `again`: the rule is signed and only needs sending, with no second signature. */
  | { readonly kind: "failed"; readonly what: Bilingual; readonly again: boolean };

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

const T = {
  sign: bi("Sign this rule", "이 규칙에 서명"),
  again: bi("Send again", "다시 보내기"),
  dismiss: bi("Dismiss", "닫기"),
  close: bi("Close", "닫기"),
  route: bi(
    "Your wallet signs a message (no gas, nothing is sent to the chain). The vault checks your signature on every fill.",
    "지갑이 메시지에 서명합니다(가스 없음, 체인에 보내지 않음). 금고는 체결할 때마다 서명을 확인합니다.",
  ),
};

interface RelayAnswer {
  ruleId?: Hex;
  error?: { message?: string; said?: Bilingual };
}

function keptText(side: "buy" | "sell"): Bilingual {
  return side === "buy"
    ? bi(
        "Kept. The agent fills it when the pool is at or under your price.",
        "보관했습니다. 풀 가격이 한도 이하일 때 에이전트가 체결합니다.",
      )
    : bi(
        "Kept. The agent fills it when the pool is at or over your price.",
        "보관했습니다. 풀 가격이 한도 이상일 때 에이전트가 체결합니다.",
      );
}

export function RuleCard({
  reading,
  card,
  onDismiss,
  takeFocus = false,
}: {
  reading: RuleReading;
  card: RuleCardData;
  onDismiss: () => void;
  /** The card answers the visitor's own message, so it takes the keyboard's focus; dismissing gives it back. */
  takeFocus?: boolean;
}) {
  const lang = reading.lang;
  const cardRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const phaseRef = useRef<HTMLParagraphElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [signature, setSignature] = useState<Hex | null>(null);
  useEffect(() => {
    if (!takeFocus) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cardRef.current?.focus();
  }, [takeFocus]);
  useEffect(() => {
    phaseRef.current?.scrollIntoView({ block: "nearest" });
  }, [phase.kind]);
  const dismiss = () => {
    const opener = openerRef.current;
    onDismiss();
    if (opener?.isConnected) opener.focus();
  };

  async function keep(signed: Hex) {
    setPhase({
      kind: "working",
      what: bi("Signed. Handing it to the agent…", "서명했습니다. 에이전트에게 넘기는 중…"),
    });
    let res: Response;
    try {
      res = await fetch("/api/rules/relay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: toJson({ rule: card.rule, signature: signed, text: card.text }),
      });
    } catch {
      return setPhase({
        kind: "failed",
        again: true,
        what: bi(
          "The app could not be reached, so nothing was kept. Your signature is still good: send it again.",
          "앱에 연결하지 못해 아무것도 보관하지 않았습니다. 서명은 그대로 유효하니 다시 보내세요.",
        ),
      });
    }
    const j = (await res.json().catch(() => ({}))) as RelayAnswer;
    if (res.ok && j.ruleId !== undefined) {
      setPhase({ kind: "done", ruleId: j.ruleId });
      window.dispatchEvent(new CustomEvent(RULES_CHANGED));
      return;
    }
    // a refusal is final for this signature; an unavailable gateway or chain is not, and the same signature is sent again
    const again = res.status >= 500 || res.status === 429;
    if (!again) setSignature(null);
    setPhase({
      kind: "failed",
      again,
      what:
        j.error?.said ??
        bi(
          `${j.error?.message ?? `The app answered ${res.status}.`} Nothing was kept.`,
          `${j.error?.message ?? `앱이 ${res.status}로 답했습니다.`} 아무것도 보관하지 않았습니다.`,
        ),
    });
  }

  async function onSign() {
    if (signature !== null) return keep(signature);
    if (provider() === null) return setPhase({ kind: "failed", what: NO_WALLET, again: false });
    try {
      setPhase({ kind: "working", what: bi("Asking your wallet…", "지갑에 요청하는 중…") });
      const c = await connect(reading.chainId, ownerOnly(reading.owner));
      if ("en" in c) return setPhase({ kind: "failed", what: c, again: false });
      const signed = await c.wallet.signTypedData({
        account: c.account,
        ...ruleTypedData(ruleFromWire(card.rule), {
          chainId: reading.chainId,
          vault: reading.vault,
          epoch: reading.epoch,
        }),
      });
      setSignature(signed);
      await keep(signed);
    } catch (e) {
      setPhase({
        kind: "failed",
        again: false,
        what: failure(e, { quoteDecimals: reading.quote.decimals, quoteSymbol: reading.quote.symbol }),
      });
    }
  }

  const finished = phase.kind === "working" || phase.kind === "done";
  return (
    <>
      <article className="proposal rule-card dm-enter" aria-label={card.title[lang]} ref={cardRef} tabIndex={-1}>
        <h3>{card.title[lang]}</h3>
        <p className="rule-words">{card.words[lang]}</p>
        <dl className="rule-rows">
          {card.rows.map((r) => (
            <div key={r.key}>
              <dt>{r.label[lang]}</dt>
              <dd className="dm-figure">{r.value[lang]}</dd>
            </div>
          ))}
        </dl>
        <ul className="notes">
          {card.notes.map((n) => (
            <li key={n.en}>{n[lang]}</li>
          ))}
        </ul>
        <p className="route">{T.route[lang]}</p>
        <div className="actions">
          {phase.kind !== "done" && (
            <button type="button" className="primary" onClick={() => void onSign()} disabled={finished}>
              {signature !== null ? T.again[lang] : T.sign[lang]}
            </button>
          )}
          <button type="button" onClick={dismiss}>
            {phase.kind === "done" ? T.close[lang] : T.dismiss[lang]}
          </button>
        </div>
      </article>
      {phase.kind !== "idle" && (
        <p className={`phase ${phase.kind}`} role="status" aria-live="polite" ref={phaseRef}>
          {phase.kind === "done" && (
            <span className="seal dm-stamp" aria-hidden="true">
              ✓
            </span>
          )}
          {phase.kind === "failed" && (
            <span className="seal" aria-hidden="true">
              ✕
            </span>
          )}
          {phase.kind === "done" ? keptText(card.side)[lang] : phase.what[lang]}
          {phase.kind === "done" && (
            <span className="dm-source" title={phase.ruleId}>
              {" "}
              · {lang === "en" ? "rule" : "규칙"} {phase.ruleId.slice(0, 10)}…{phase.ruleId.slice(-6)}
            </span>
          )}
        </p>
      )}
    </>
  );
}
