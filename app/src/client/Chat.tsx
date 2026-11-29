"use client";
/**
 * The conversation (PRD C3, C4, C5): one place to type. A question is answered from what the chain shows this turn,
 * each line with its source and the receipt beneath; a setting said in words goes to the proposal card. Every reply
 * has passed the number checker and the narration screen on the server; when a reply was replaced, it says so.
 */
import { useState, type FormEvent } from "react";
import type { Bilingual } from "../lib/controls/proposal";
import type { Chart } from "../lib/answer/chart";
import { Controls } from "./Controls";
import { LineChart } from "./LineChart";

type Lang = "en" | "ko";

interface WireTag {
  readonly kind: "live" | "computed" | "record" | "rule" | "missing";
  readonly block?: string;
  readonly entry?: number;
  readonly from?: readonly string[];
}

interface Turn {
  readonly id: number;
  readonly q: string;
  readonly lang: Lang;
  readonly kind: string;
  readonly lines: readonly { readonly text: Bilingual; readonly tag: WireTag }[];
  readonly receipt: readonly { readonly id: string; readonly what: Bilingual; readonly block?: string }[];
  readonly replaced: boolean;
  readonly chart: Chart | null;
  readonly error: string | null;
}

const TAG: Readonly<Record<WireTag["kind"], Bilingual>> = {
  live: { en: "live", ko: "실시간" },
  computed: { en: "computed", ko: "계산" },
  record: { en: "record", ko: "기록" },
  rule: { en: "rule", ko: "규칙" },
  missing: { en: "not read", ko: "읽지 못함" },
};

function tagText(t: WireTag, lang: Lang): string {
  if (t.kind === "live" && t.block)
    return `${TAG.live[lang]} · ${lang === "en" ? "block" : "블록"} ${Number(t.block).toLocaleString("en-US")}`;
  if (t.kind === "record" && t.entry !== undefined) return `${TAG.record[lang]} #${t.entry}`;
  return TAG[t.kind][lang];
}

const EXAMPLES: Readonly<Record<Lang, readonly string[]>> = {
  en: ["What am I holding?", "How am I doing?", "What are my limits?", "Is WHSK cheap here?", "What did you do today?"],
  ko: ["뭘 갖고 있어?", "수익 어때?", "한도 알려줘", "지금 WHSK 싸?", "오늘 뭐 했어?"],
};

/**
 * `pageLang` is the page's own language: its headings stay in it. Each answer is in the language it was asked in, and the
 * place to type follows what is being typed.
 */
export function Chat({ pageLang = "en" }: { pageLang?: Lang } = {}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<readonly Turn[]>([]);
  const [setting, setSetting] = useState<{ text: string; n: number } | undefined>(undefined);
  const lang: Lang = /[가-힣]/.test(text) ? "ko" : (turns.at(-1)?.lang ?? pageLang);

  async function ask(q: string) {
    if (q.trim().length === 0 || busy) return;
    setBusy(true);
    const id = (turns.at(-1)?.id ?? 0) + 1;
    const qLang: Lang = /[가-힣]/.test(q) ? "ko" : "en";
    try {
      const res = await fetch(`/api/ask?q=${encodeURIComponent(q)}`, { cache: "no-store" });
      const j = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const message = (j.error as { message?: string } | undefined)?.message ?? `HTTP ${res.status}`;
        setTurns((t) => [
          ...t,
          { id, q, lang: qLang, kind: "error", lines: [], receipt: [], replaced: false, chart: null, error: message },
        ]);
        return;
      }
      const turn: Turn = {
        id,
        q,
        lang: qLang,
        kind: String(j.kind),
        lines: j.lines as Turn["lines"],
        receipt: j.receipt as Turn["receipt"],
        replaced: Boolean(j.replaced),
        chart: (j.chart as Chart | null | undefined) ?? null,
        error: null,
      };
      setTurns((t) => [...t, turn]);
      if (turn.kind === "setting") setSetting({ text: q, n: id });
    } catch (e) {
      setTurns((t) => [
        ...t,
        {
          id,
          q,
          lang: qLang,
          kind: "error",
          lines: [],
          receipt: [],
          replaced: false,
          chart: null,
          error: (e as Error).message,
        },
      ]);
    } finally {
      setBusy(false);
      setText("");
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void ask(text);
  }

  return (
    <section className="card chat" aria-labelledby="chat-title">
      <h2 id="chat-title" className="controls-title">
        {pageLang === "en" ? "Ask Daruma" : "다루마에게 묻기"}
      </h2>
      <ol className="turns" aria-live="polite">
        {turns.map((t) => (
          <li key={t.id} className="turn dm-enter">
            <p className="you" lang={t.lang}>
              {t.q}
            </p>
            {t.error !== null ? (
              <p className="phase failed" role="status">
                {t.error}
              </p>
            ) : (
              <div className="reply" lang={t.lang}>
                {t.replaced && (
                  <p className="replaced">
                    {t.lang === "en"
                      ? "The first draft said more than the chain shows, so this reply is built from the facts alone."
                      : "처음 답이 체인이 보여 주는 것보다 많이 말해, 사실만으로 다시 만든 답입니다."}
                  </p>
                )}
                <ul className="lines">
                  {t.lines.map((l, i) => (
                    <li key={i}>
                      <span>{l.text[t.lang]}</span>{" "}
                      <span className={`tag ${l.tag.kind}`}>{tagText(l.tag, t.lang)}</span>
                    </li>
                  ))}
                </ul>
                {t.chart !== null && <LineChart chart={t.chart} lang={t.lang} />}
                {t.receipt.length > 0 && (
                  <details className="receipt">
                    <summary>
                      {t.lang === "en"
                        ? `Receipt · ${t.receipt.length} source${t.receipt.length === 1 ? "" : "s"}`
                        : `영수증 · 출처 ${t.receipt.length}개`}
                    </summary>
                    <ul>
                      {t.receipt.map((s) => (
                        <li key={s.id} className="dm-source">
                          {s.what[t.lang]}
                          {s.block !== undefined &&
                            ` · ${t.lang === "en" ? "block" : "블록"} ${Number(s.block).toLocaleString("en-US")}`}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      {turns.length === 0 && (
        <div className="examples">
          {EXAMPLES[lang].map((x) => (
            <button key={x} type="button" onClick={() => void ask(x)} disabled={busy}>
              {x}
            </button>
          ))}
        </div>
      )}
      {/* the proposal card and the queued changes belong to the conversation, above the place to type */}
      <Controls embedded {...(setting === undefined ? {} : { request: setting })} />
      <form onSubmit={onSubmit} className="ask">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={280}
          placeholder={
            lang === "en"
              ? "Ask, or set a limit in words: “what am I holding”, “max 25 a trade”"
              : "묻거나 말로 한도를 정하세요: “뭘 갖고 있어?”, “한 번에 25까지”"
          }
          aria-label={lang === "en" ? "Ask Daruma or change a setting" : "다루마에게 묻거나 설정 바꾸기"}
        />
        <button type="submit" disabled={busy || text.trim().length === 0}>
          {busy ? "…" : lang === "en" ? "Send" : "보내기"}
        </button>
      </form>
    </section>
  );
}
