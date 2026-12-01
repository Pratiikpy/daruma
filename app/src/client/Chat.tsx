"use client";
/**
 * The conversation (PRD C3, C4, C5; PRODUCT 4.3): one place to type. A question is answered from what the chain shows
 * this turn, each line with its source and the receipt beneath; a setting said in words goes to the proposal card, and an order with a price limit goes to the rule card the owner signs. Every
 * reply has passed the number checker and the narration screen on the server; when a reply was replaced, it says so.
 *
 * While an answer is made, a status line above the composer shows the phase, the time and Stop; the composer stays
 * usable and further questions wait their turn. `/` opens the commands. An empty conversation greets, offers questions
 * that fill the composer, and shows the first-run checklist.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { Chart } from "../lib/answer/chart";
import { matchCommands, questionOf, STRIP_EVENT, type Command } from "../lib/chat/commands";
import type { Bilingual } from "../lib/controls/proposal";
import { Checklist } from "./Checklist";
import { Controls } from "./Controls";
import { RuleProposal } from "./RuleProposal";
import { LineChart } from "./LineChart";
import { readTag, type Mode } from "../lib/mode";
import { useLive } from "./LiveProvider";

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
  /** Why it has no answer: it failed, or it was stopped. */
  readonly error: { readonly kind: "failed" | "stopped"; readonly detail: string } | null;
}

const TAG: Readonly<Record<WireTag["kind"], Bilingual>> = {
  live: { en: "live", ko: "실시간" },
  computed: { en: "computed", ko: "계산" },
  record: { en: "record", ko: "기록" },
  rule: { en: "rule", ko: "규칙" },
  missing: { en: "not read", ko: "읽지 못함" },
};

function tagText(t: WireTag, lang: Lang, mode: Mode | undefined): string {
  if (t.kind === "live" && t.block)
    return `${readTag(mode, lang)} · ${lang === "en" ? "block" : "블록"} ${Number(t.block).toLocaleString("en-US")}`;
  if (t.kind === "live") return readTag(mode, lang);
  if (t.kind === "record" && t.entry !== undefined) return `${TAG.record[lang]} #${t.entry}`;
  return TAG[t.kind][lang];
}

/** Questions the chat answers from the chain today (each proven in the chat browser run). */
const EXAMPLES: Readonly<Record<Lang, readonly string[]>> = {
  en: ["What am I holding?", "How am I doing?", "What are my limits?", "Is WHSK cheap here?", "What did you do today?"],
  ko: ["뭘 갖고 있어?", "수익 어때?", "한도 알려줘", "지금 WHSK 싸?", "오늘 뭐 했어?"],
};

const T = {
  greet: {
    en: "Hello. I trade HSKSwap inside the limits you set, and I can show you everything I do.",
    ko: "안녕하세요. 정해 주신 한도 안에서 HSKSwap을 거래하고, 하는 일을 모두 보여 드립니다.",
  },
  try: { en: "Try one, or edit it first:", ko: "하나 골라 보거나 고쳐서 물어보세요:" },
  failed: {
    en: "I could not answer just now. Your funds and limits are unaffected.",
    ko: "지금 답하지 못했습니다. 자금과 한도에는 영향이 없습니다.",
  },
  stopped: { en: "Stopped. Nothing was sent.", ko: "멈췄습니다. 아무것도 보내지 않았습니다." },
  retry: { en: "Retry", ko: "다시 시도" },
  stop: { en: "Stop", ko: "멈춤" },
  reading: { en: "Reading the chain", ko: "체인을 읽는 중" },
  waiting: { en: "waiting", ko: "대기" },
  newAnswer: { en: "New answer ↓", ko: "새 답변 ↓" },
  commands: { en: "Commands", ko: "명령" },
} as const satisfies Record<string, Bilingual>;

/** Near the bottom of the page: a new answer is in view, so no pill is needed. */
const NEAR_BOTTOM_PX = 240;

/**
 * `pageLang` is the page's own language: its headings stay in it. Each answer is in the language it was asked in, and the
 * place to type follows what is being typed.
 */
export function Chat({ pageLang = "en", initial = "" }: { pageLang?: Lang; initial?: string } = {}) {
  const mode = useLive().card?.mode;
  // a question chosen elsewhere arrives in the composer, to be read and sent by the visitor
  const [text, setText] = useState(initial);
  const [turns, setTurns] = useState<readonly Turn[]>([]);
  const [queue, setQueue] = useState<readonly string[]>([]);
  const [running, setRunning] = useState<{ q: string; since: number } | null>(null);
  const [now, setNow] = useState(0);
  const [pill, setPill] = useState(false);
  const [menuAt, setMenuAt] = useState(0);
  const [setting, setSetting] = useState<{ text: string; n: number } | undefined>(undefined);
  const [rule, setRule] = useState<{ text: string; n: number } | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastTurnRef = useRef<HTMLLIElement>(null);
  const lang: Lang = /[가-힣]/.test(text) ? "ko" : (turns.at(-1)?.lang ?? pageLang);
  const menu = matchCommands(text);

  // the status line's clock, only while something runs
  useEffect(() => {
    if (running === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [running]);

  const answer = useCallback(async (q: string) => {
    const id = nextId.current++;
    const qLang: Lang = /[가-힣]/.test(q) ? "ko" : "en";
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning({ q, since: Date.now() });
    const blank = { lines: [], receipt: [], replaced: false, chart: null } as const;
    try {
      const res = await fetch(`/api/ask?q=${encodeURIComponent(q)}`, { cache: "no-store", signal: controller.signal });
      const j = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        // the RPC asking to wait comes with its own sentence in both languages (Z7b)
        const err = j.error as { message?: string; said?: { en: string; ko: string } } | undefined;
        const detail = err?.said?.[qLang] ?? err?.message ?? `HTTP ${res.status}`;
        setTurns((t) => [...t, { id, q, lang: qLang, kind: "error", ...blank, error: { kind: "failed", detail } }]);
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
      if (turn.kind === "rule") setRule({ text: q, n: id });
    } catch (e) {
      const stopped = controller.signal.aborted;
      setTurns((t) => [
        ...t,
        {
          id,
          q,
          lang: qLang,
          kind: "error",
          ...blank,
          error: { kind: stopped ? "stopped" : "failed", detail: stopped ? "" : (e as Error).message },
        },
      ]);
    } finally {
      abortRef.current = null;
      setRunning(null);
    }
  }, []);

  // questions asked while one is answered wait their turn, in order
  useEffect(() => {
    if (running !== null || queue.length === 0) return;
    const [q, ...rest] = queue;
    setQueue(rest);
    if (q !== undefined) void answer(q);
  }, [queue, running, answer]);

  // a new answer arriving while the reader has scrolled up gets a pill instead of a jump
  useEffect(() => {
    if (turns.length === 0) return;
    const fromBottom = document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
    setPill(fromBottom > NEAR_BOTTOM_PX);
  }, [turns.length]);
  useEffect(() => {
    if (!pill) return;
    const onScroll = () => {
      const fromBottom = document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
      if (fromBottom <= NEAR_BOTTOM_PX) setPill(false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [pill]);

  function enqueue(q: string) {
    if (q.trim().length === 0) return;
    setQueue((x) => [...x, q.trim()]);
    setText("");
  }

  function run(c: Command) {
    const q = questionOf(c, lang);
    if (q !== null) enqueue(q);
    else if (c.run.kind === "strip") {
      window.dispatchEvent(new CustomEvent(STRIP_EVENT, { detail: { act: c.run.act } }));
      setText("");
    }
    setMenuAt(0);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const exact = menu.find((c) => `/${c.name}` === text.trim().toLowerCase());
    const chosen = exact ?? menu[Math.min(menuAt, menu.length - 1)];
    if (chosen !== undefined) return run(chosen);
    enqueue(text);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (menu.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setMenuAt((i) => (i + 1) % menu.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setMenuAt((i) => (i - 1 + menu.length) % menu.length);
    } else if (e.key === "Escape") {
      setText("");
    }
  }

  const elapsed = running === null ? 0 : Math.max(0, (now - running.since) / 1000);
  return (
    <section className="card chat" aria-labelledby="chat-title">
      <h2 id="chat-title" className="controls-title">
        {pageLang === "en" ? "Ask Daruma" : "다루마에게 묻기"}
      </h2>
      {turns.length === 0 && running === null ? (
        <div className="welcome">
          <p className="greet">{T.greet[pageLang]}</p>
          <Checklist lang={pageLang} />
          <p className="dm-source">{T.try[pageLang]}</p>
          <div className="examples">
            {EXAMPLES[pageLang].map((x) => (
              <button
                key={x}
                type="button"
                onClick={() => {
                  // fill the composer, to be edited before sending (PRODUCT 4.2)
                  setText(x);
                  inputRef.current?.focus();
                }}
              >
                {x}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <ol className="turns" aria-live="polite">
        {turns.map((t, i) => (
          <li key={t.id} className="turn dm-enter" ref={i === turns.length - 1 ? lastTurnRef : undefined}>
            <p className="you" lang={t.lang}>
              {t.q}
            </p>
            {t.error !== null ? (
              <div className={`phase ${t.error.kind === "stopped" ? "pending" : "failed"}`} role="status">
                <span>{(t.error.kind === "stopped" ? T.stopped : T.failed)[t.lang]}</span>
                {t.error.detail ? <span className="dm-source block">{t.error.detail}</span> : null}
                <button type="button" onClick={() => enqueue(t.q)}>
                  {T.retry[t.lang]}
                </button>
              </div>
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
                  {t.lines.map((l, k) => (
                    <li key={k}>
                      <span>{l.text[t.lang]}</span>{" "}
                      <span className={`tag ${l.tag.kind}`}>{tagText(l.tag, t.lang, mode)}</span>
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
      {pill ? (
        <button
          type="button"
          className="new-pill"
          onClick={() => {
            lastTurnRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
            setPill(false);
          }}
        >
          {T.newAnswer[lang]}
        </button>
      ) : null}
      {/* the proposal card and the queued changes belong to the conversation, above the place to type */}
      <Controls embedded {...(setting === undefined ? {} : { request: setting })} />
      <RuleProposal {...(rule === undefined ? {} : { request: rule })} />
      {running === null ? null : (
        <p className="status-line">
          {/* announced once per question; the seconds beside it count on screen only */}
          <span className="sr-only" role="status">
            {T.reading[lang]}: “{running.q}”
          </span>
          <span className="dm-source" aria-hidden="true">
            {T.reading[lang]}: “{running.q}” · {elapsed.toFixed(1)} s
            {queue.length > 0 ? ` · ${queue.length} ${T.waiting[lang]}` : ""}
          </span>
          <button type="button" onClick={() => abortRef.current?.abort()}>
            {T.stop[lang]}
          </button>
        </p>
      )}
      <form onSubmit={onSubmit} className="ask">
        {menu.length > 0 ? (
          <ul className="command-menu" role="listbox" aria-label={T.commands[lang]} id="chat-commands">
            {menu.map((c, i) => (
              <li
                key={c.name}
                role="option"
                aria-selected={i === Math.min(menuAt, menu.length - 1)}
                className={i === Math.min(menuAt, menu.length - 1) ? "on" : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  run(c);
                }}
              >
                <span className="dm-figure">/{c.name}</span> <span className="dm-source">{c.help[lang]}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <input
          ref={inputRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMenuAt(0);
          }}
          onKeyDown={onKey}
          maxLength={280}
          role="combobox"
          aria-expanded={menu.length > 0}
          aria-controls="chat-commands"
          aria-autocomplete="list"
          placeholder={
            lang === "en"
              ? "Ask, set a limit in words, or type / for commands"
              : "묻거나 말로 한도를 정하거나 / 로 명령을 여세요"
          }
          aria-label={lang === "en" ? "Ask Daruma or change a setting" : "다루마에게 묻거나 설정 바꾸기"}
        />
        <button type="submit" disabled={text.trim().length === 0}>
          {lang === "en" ? "Send" : "보내기"}
        </button>
      </form>
    </section>
  );
}
