// The front door (E6): what Daruma is, what holds it, what it is doing right now and where to check it, read-only and
// in the visitor's language. Every figure is read when the page is served (the price watch, the vault's limits at a
// block, the deployment record) or streams in the live card; the prose states only what the code does.
import "./landing.css";
import Link from "next/link";
import { Suspense } from "react";
import { HeroMascot } from "../client/landing/HeroMascot";
import { LiveCardView } from "../client/LiveCardView";
import { explorerAddress } from "../lib/chains";
import {
  ASK,
  CAN,
  CANNOT,
  watchLabel,
  KEY_RULES,
  ruleLine,
  signatureLine,
  STEPS,
  watch,
  watchLine,
} from "../lib/landing";

import { readLanding, readLandingLimits } from "../server/landing";
import type { Lang } from "../lib/i18n";
import { readPrefs } from "../server/prefs";
import { readTag, runsOn } from "../lib/mode";
import { live } from "../server/live";
import { PendingRead } from "../client/PendingRead";

export const dynamic = "force-dynamic";

const T = {
  eyebrow: { en: "An AI trading agent for HSKSwap", ko: "HSKSwap을 위한 AI 트레이딩 에이전트" },
  title: {
    en: "It trades inside the limits you set, and shows you every step.",
    ko: "정해 준 한도 안에서 거래하고, 모든 과정을 보여 줍니다.",
  },
  lead: {
    en: "Your money stays in a vault contract that you own. The agent's key can only swap inside your limits, and the vault checks every trade against them on chain. Ask it anything, in English or Korean: every line of every answer names where it came from.",
    ko: "돈은 당신이 소유한 금고 컨트랙트에 머뭅니다. 에이전트의 키는 한도 안에서 스왑만 할 수 있고, 금고는 모든 거래를 체인에서 한도와 대조합니다. 영어나 한국어로 무엇이든 물어보세요. 모든 답의 모든 줄이 출처를 밝힙니다.",
  },
  chat: { en: "Open the chat", ko: "대화 열기" },
  desk: { en: "See what it is doing", ko: "하는 일 보기" },
  marks: [
    { en: "The contract enforces your limits.", ko: "컨트랙트가 한도를 지킵니다." },
    { en: "Only your signature changes them.", ko: "서명으로만 바뀝니다." },
    { en: "Every figure names its source.", ko: "모든 숫자가 출처를 밝힙니다." },
  ],
  live: { en: "The vault, live", ko: "실시간 금고" },
  liveLead: {
    en: "This card streams from HSK Chain: a new block, a new reading. No wallet is needed to see it.",
    ko: "이 카드는 HSK Chain에서 블록마다 새로 읽습니다. 보는 데 지갑이 필요 없습니다.",
  },
  holds: { en: "What holds it", ko: "무엇이 지키나" },
  rules: { en: "Your limits, in force", ko: "적용 중인 한도" },
  rulesNone: {
    en: "The limits could not be read from HSK Chain just now.",
    ko: "지금 HSK Chain에서 한도를 읽지 못했습니다.",
  },
  allRules: { en: "Every limit", ko: "모든 한도" },
  can: { en: "The agent's key can", ko: "에이전트 키가 할 수 있는 것" },
  cannot: { en: "It cannot", ko: "할 수 없는 것" },
  sign: { en: "Only your signature changes a limit", ko: "한도는 서명으로만 바뀝니다" },
  how: { en: "How one trade happens", ko: "거래 하나가 이루어지는 과정" },
  ask: { en: "Ask it", ko: "물어보기" },
  askLead: {
    en: "Each question opens the chat with it filled in; nothing is sent until you press Send.",
    ko: "질문을 누르면 대화창에 채워집니다. 보내기를 누르기 전에는 아무것도 보내지 않습니다.",
  },
  contracts: { en: "Check it yourself", ko: "직접 확인하기" },
  contractsLead: {
    en: "Every contract this vault runs on, with its verified source.",
    ko: "이 금고가 쓰는 모든 컨트랙트와 검증된 소스.",
  },
  source: { en: "source", ko: "소스" },
  library: { en: "library", ko: "라이브러리" },
} as const;

const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default async function Landing() {
  const { lang, theme } = await readPrefs();
  const now = Math.floor(Date.now() / 1000);
  const r = await readLanding();
  const w = watch(r.spread.view, r.spread.why, Date.now(), r.spreadStaleMs);
  return (
    <main className="shell landing">
      <section className="landing-hero" aria-labelledby="landing-title">
        <p className="refusal-note">
          <span className="refusal-pill">{watchLabel(w)[lang]}</span>
          <span>{watchLine(w, lang)}</span>
        </p>
        <div className="hero-body">
          <div className="hero-words">
            <p className="eyebrow">{T.eyebrow[lang]}</p>
            <h1 id="landing-title" className="dm-display">
              {T.title[lang]}
            </h1>
            <p className="hero-lead">{T.lead[lang]}</p>
            <div className="hero-actions">
              <Link href="/chat" prefetch={false} className="cta primary">
                {T.chat[lang]}
              </Link>
              <Link href="/desk" prefetch={false} className="cta">
                {T.desk[lang]}
              </Link>
            </div>
            <ul className="hero-marks">
              {T.marks.map((m) => (
                <li key={m.en}>{m[lang]}</li>
              ))}
            </ul>
          </div>
          <HeroMascot lang={lang} theme={theme} />
        </div>
      </section>

      <section className="landing-section" aria-labelledby="live-title">
        <SectionHead id="live-title" title={T.live[lang]} lead={T.liveLead[lang]} />
        <LiveCardView serverNow={now} lang={lang} />
      </section>

      <section className="landing-section" aria-labelledby="holds-title">
        <SectionHead id="holds-title" title={T.holds[lang]} />
        <div className="plates">
          <Suspense fallback={<PlateWaiting title={T.rules[lang]} lang={lang} />}>
            <RulesPlate lang={lang} />
          </Suspense>
          <article className="plate">
            <h3>{T.can[lang]}</h3>
            <ul className="can-list">
              {CAN.map((c) => (
                <li key={c.en}>
                  <span className="mark-yes" aria-hidden="true">
                    ✓
                  </span>
                  {c[lang]}
                </li>
              ))}
            </ul>
            <h3>{T.cannot[lang]}</h3>
            <ul className="can-list">
              {CANNOT.map((c) => (
                <li key={c.en}>
                  <span className="mark-no" aria-hidden="true">
                    ✕
                  </span>
                  {c[lang]}
                </li>
              ))}
            </ul>
          </article>
          <Suspense fallback={<PlateWaiting title={T.sign[lang]} lang={lang} seal />}>
            <SignaturePlate lang={lang} />
          </Suspense>
        </div>
      </section>

      <section className="landing-section" aria-labelledby="how-title">
        <SectionHead id="how-title" title={T.how[lang]} />
        <ol className="steps">
          {STEPS.map((s, i) => (
            <li key={s.title.en}>
              <span className="step-n dm-figure" aria-hidden="true">
                {i + 1}
              </span>
              <h3>{s.title[lang]}</h3>
              <p>{s.body[lang]}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="landing-section" aria-labelledby="ask-title">
        <SectionHead id="ask-title" title={T.ask[lang]} lead={T.askLead[lang]} />
        <ul className="ask-list">
          {ASK.map((q) => (
            <li key={q.en}>
              <Link href={`/chat?q=${encodeURIComponent(q[lang])}`} prefetch={false}>
                {q[lang]}
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <section className="landing-section" aria-labelledby="contracts-title">
        <SectionHead id="contracts-title" title={T.contracts[lang]} lead={T.contractsLead[lang]} />
        <ul className="contract-list">
          {r.contracts.map((c) => {
            const at = explorerAddress(r.chainId, c.address);
            return (
              <li key={c.address}>
                <span className="contract-name">
                  {c.name}
                  {c.library ? <span className="dm-source"> · {T.library[lang]}</span> : null}
                </span>
                {at === null ? (
                  <code>{short(c.address)}</code>
                ) : (
                  <a href={at} target="_blank" rel="noopener noreferrer">
                    <code title={c.address}>{short(c.address)}</code>
                  </a>
                )}
                {c.source === null ? null : (
                  <a href={c.source} target="_blank" rel="noopener noreferrer" className="dm-source">
                    {T.source[lang]} ↗
                  </a>
                )}
              </li>
            );
          })}
        </ul>
        <p className="dm-source">{runsOn(r.chainId, live().card?.mode, lang)}</p>
      </section>
    </main>
  );
}

function SectionHead({ id, title, lead }: { id: string; title: string; lead?: string }) {
  return (
    <header className="section-head">
      <h2 id={id} className="dm-display">
        {title}
      </h2>
      {lead === undefined ? null : <p>{lead}</p>}
    </header>
  );
}

/** The limits read through the limits screen's shared reader: the current reading, or the last good one. */
async function limitsNow() {
  const r = await readLandingLimits();
  return r.ok ? r.facts : r.last;
}

/** Whether the limits' first reading is still on its way (said as reading, never as a failure). */
async function limitsPending(): Promise<boolean> {
  const r = await readLandingLimits();
  return !r.ok && r.pending && r.last === null;
}

async function RulesPlate({ lang }: { lang: Lang }) {
  const facts = await limitsNow();
  if (facts === null)
    return (
      <article className="plate">
        <h3>{T.rules[lang]}</h3>
        {(await limitsPending()) ? (
          <PendingRead what={{ en: "your limits", ko: "한도" }} lang={lang} />
        ) : (
          <p className="dm-source">{T.rulesNone[lang]}</p>
        )}
      </article>
    );
  const ctx = {
    quoteDecimals: facts.quoteDecimals,
    quoteSymbol: facts.quoteSymbol,
    maxTwapWindow: facts.maxTwapWindow,
    now: facts.blockTime,
  };
  return (
    <article className="plate">
      <h3>{T.rules[lang]}</h3>
      <ul className="rule-list">
        {KEY_RULES.map((f) => (
          <li key={f}>{ruleLine(f, facts.mandate, ctx, lang)}</li>
        ))}
      </ul>
      <p className="dm-source">
        {readTag(live().card?.mode, lang)} · {lang === "en" ? "block" : "블록"} {facts.block.toLocaleString("en-US")} ·{" "}
        {lang === "en" ? "version" : "버전"} {facts.mandate.version.toString()} ·{" "}
        <Link href="/limits" prefetch={false}>
          {T.allRules[lang]}
        </Link>
      </p>
    </article>
  );
}

async function SignaturePlate({ lang }: { lang: Lang }) {
  const facts = await limitsNow();
  return (
    <article className="plate seal">
      <h3>{T.sign[lang]}</h3>
      <p>{facts === null ? T.rulesNone[lang] : signatureLine(facts.loosenDelay, lang)}</p>
      <span className="hanko" aria-hidden="true">
        印
      </span>
    </article>
  );
}

/** A plate whose figures are still being read: its title, and a line saying so. */
function PlateWaiting({ title, lang, seal = false }: { title: string; lang: Lang; seal?: boolean }) {
  return (
    <article className={`plate${seal ? " seal" : ""}`} aria-busy="true">
      <h3>{title}</h3>
      <p className="dm-source">{lang === "en" ? "Reading HSK Chain…" : "HSK Chain을 읽는 중…"}</p>
    </article>
  );
}
