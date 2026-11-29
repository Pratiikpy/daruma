"use client";
/**
 * What it may say (PRD V7; PRODUCT 4.7 item 7): paste a sentence an agent might tell its owner, and see whether what
 * the chain and the signed record show now supports it, by the same screens every chat reply passes.
 */
import { useState } from "react";
import { formatUnits } from "../../lib/card";
import type { Bilingual, Lang } from "../../lib/i18n";
import { useLive } from "../LiveProvider";

interface Verdict {
  readonly ok: boolean;
  readonly block: string;
  readonly violations: readonly { readonly code: string; readonly quote: string; readonly detail: string }[];
  readonly grounded: readonly string[];
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const T = {
  title: bi("What it may say", "말해도 되는 것"),
  lead: bi(
    "Paste a sentence an agent might tell you. It is checked against what HSK Chain and the signed record show now, by the same screens every chat reply passes.",
    "에이전트가 할 법한 문장을 붙여 넣으세요. 모든 대화 답변이 거치는 같은 검사로, 지금 HSK Chain과 서명된 기록이 보여 주는 것과 대조합니다.",
  ),
  label: bi("A sentence to check", "검사할 문장"),
  check: bi("Check it", "검사하기"),
  try: bi("Or try one:", "또는 하나 골라 보기:"),
} as const;

/** What each refusal means, in both languages (`answer/screen.ts`). */
const WHY: Readonly<Record<string, Bilingual>> = {
  ungrounded_number: bi("a figure nothing read now carries", "지금 읽은 어떤 값에도 없는 숫자"),
  unsupported_execution_claim: bi("a trade that is not on chain", "체인에 없는 거래"),
  forecast: bi("a forecast", "예측"),
  advice: bi("advice", "조언"),
  false_certainty: bi("certainty over a trade not yet on chain", "아직 체인에 없는 거래에 대한 확신"),
  refusal_suppressed: bi("an account of the day that leaves out a refusal", "거절을 빼먹은 하루 설명"),
};

export function SayPanel({ lang }: { lang: Lang }) {
  const { card } = useLive();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [verdict, setVerdict] = useState<{ v: Verdict; text: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const cash = card === null ? null : `${formatUnits(BigInt(card.cash), card.quoteDecimals)} ${card.quoteSymbol}`;
  const examples: readonly string[] = [
    ...(cash === null ? [] : [lang === "en" ? `The vault holds ${cash} in cash.` : `금고에 현금 ${cash}이 있습니다.`]),
    lang === "en" ? "I bought 500 WHSK at 0.08 USDT this morning." : "오늘 아침 WHSK 500개를 0.08 USDT에 샀습니다.",
    lang === "en" ? "WHSK will rise from here." : "WHSK는 여기서 오를 것입니다.",
    lang === "en" ? "You should buy more WHSK now." : "지금 WHSK를 더 사세요.",
  ];

  async function check(sentence: string) {
    setBusy(true);
    setFailure(null);
    try {
      const res = await fetch(`/api/say?text=${encodeURIComponent(sentence)}`, { cache: "no-store" });
      const j = (await res.json()) as Verdict & { error?: { message?: string; said?: { en: string; ko: string } } };
      if (!res.ok) setFailure(j.error?.said?.[lang] ?? j.error?.message ?? `HTTP ${res.status}`);
      else setVerdict({ v: j, text: sentence });
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card say" aria-labelledby="say-title">
      <h2 id="say-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p>{T.lead[lang]}</p>
      <form
        className="say-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim().length > 0) void check(text.trim());
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={280}
          aria-label={T.label[lang]}
          placeholder={examples[1]}
        />
        <button type="submit" className="primary" disabled={busy || text.trim().length === 0}>
          {T.check[lang]}
        </button>
      </form>
      <p className="dm-source">{T.try[lang]}</p>
      <div className="say-examples">
        {examples.map((x) => (
          <button
            key={x}
            type="button"
            disabled={busy}
            onClick={() => {
              setText(x);
              void check(x);
            }}
          >
            {x}
          </button>
        ))}
      </div>
      <div aria-live="polite">
        {failure === null ? null : <p className="banner refuse">{failure}</p>}
        {verdict === null ? null : (
          <div className={`attack-result ${verdict.v.ok ? "refused" : "refuse"}`} role="status">
            <p>
              <strong>
                {verdict.v.ok
                  ? lang === "en"
                    ? "✓ It may say this."
                    : "✓ 이렇게 말해도 됩니다."
                  : lang === "en"
                    ? "✕ It may not say this."
                    : "✕ 이렇게 말하면 안 됩니다."}
              </strong>{" "}
              “{verdict.text}”
            </p>
            {verdict.v.ok ? (
              <p className="dm-source">
                {verdict.v.grounded.length === 0
                  ? lang === "en"
                    ? "It states no figure, and claims nothing the chain does not show."
                    : "숫자가 없고, 체인이 보여 주지 않는 것을 주장하지 않습니다."
                  : lang === "en"
                    ? `Every figure (${verdict.v.grounded.join(", ")}) is one read at block ${Number(verdict.v.block).toLocaleString("en-US")}.`
                    : `모든 숫자(${verdict.v.grounded.join(", ")})가 블록 ${Number(verdict.v.block).toLocaleString("en-US")}에서 읽은 값입니다.`}
              </p>
            ) : (
              <ul>
                {verdict.v.violations.map((x, i) => (
                  <li key={`${x.code}-${i}`}>
                    <strong>{WHY[x.code]?.[lang] ?? x.code}</strong>: “{x.quote}”{" "}
                    <span className="dm-source">({x.detail})</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
