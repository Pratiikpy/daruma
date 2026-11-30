"use client";
/**
 * The pinned live card (PRD C1, C2), drawn with the brand kit: equity at both marks, today, open profit and loss at both
 * marks with the one-line reason they differ, each position, the mandate's meters, the block and its age. Every figure
 * carries its source tag; gain and loss carry a glyph and a word as well as a colour. In English or Korean (C8).
 */
import { useEffect, useRef, useState } from "react";
import { formatPrice, formatUnits, type Price } from "../lib/card";
import type { Bilingual, Lang } from "../lib/i18n";
import type { Wire } from "./useLiveCard";
import { useLive } from "./LiveProvider";
import { isFresh } from "../lib/fresh";
import { FOLD_COOKIE } from "./foldCookie";

const big = (s: string): bigint => BigInt(s);
const price = (p: Wire<Price>): Price => ({ num: big(p.num), den: big(p.den) });

const T = {
  card: { en: "Live card", ko: "실시간 카드" },
  reading: { en: "Reading the vault from HSK Chain…", ko: "HSK Chain에서 금고를 읽는 중…" },
  live: { en: "streaming", ko: "실시간" },
  reconnecting: { en: "reconnecting", ko: "다시 연결 중" },
  connecting: { en: "connecting", ko: "연결 중" },
  chain: { en: "chain", ko: "체인" },
  block: { en: "block", ko: "블록" },
  ago: { en: "s ago", ko: "초 전" },
  failed: { en: "last read failed:", ko: "마지막 읽기 실패:" },
  atPool: { en: "Equity at the pool's price", ko: "풀 가격 기준 평가액" },
  atWorld: { en: "At the world price", ko: "외부 가격 기준" },
  notFresh: { en: "not fresh", ko: "오래됨" },
  today: { en: "Today", ko: "오늘" },
  twap: { en: "at the vault's TWAP valuation", ko: "금고의 시간가중 평가 기준" },
  noPositions: { en: "No open positions. Cash", ko: "열린 포지션이 없습니다. 현금" },
  asset: { en: "Asset", ko: "자산" },
  held: { en: "Held", ko: "보유량" },
  paid: { en: "Paid", ko: "매수 금액" },
  poolPrice: { en: "Pool price", ko: "풀 가격" },
  worldPrice: { en: "World price", ko: "외부 가격" },
  openPool: { en: "Open at pool", ko: "풀 기준 손익" },
  openWorld: { en: "Open at world", ko: "외부 기준 손익" },
  stale: { en: "stale", ko: "오래됨" },
  meters: { en: "Today against the mandate", ko: "오늘의 한도 사용" },
  of: { en: "of", ko: "/" },
  trading: { en: "trading inside its limits", ko: "한도 안에서 거래 중" },
  liveStale: { en: "The live card is behind the chain.", ko: "라이브 카드가 체인보다 늦습니다." },
  liveBusy: {
    en: "HSK Chain's public RPC asked us to wait; the live card is behind.",
    ko: "HSK Chain 공개 RPC가 잠시 기다려 달라고 해 라이브 카드가 늦습니다.",
  },
  paused: { en: "halted: nothing trades until the owner resumes", ko: "중지됨: 소유자가 재개할 때까지 거래하지 않음" },
  entriesPaused: { en: "new entries paused; exits still work", ko: "신규 진입 멈춤, 청산은 작동" },
  expired: {
    en: "not trading: your limits have expired; renew them to trade again",
    ko: "거래 안 함: 한도 기간이 끝났습니다. 다시 거래하려면 갱신하세요",
  },
  agentStopped: {
    en: "not trading: the agent has stopped sending heartbeats",
    ko: "거래 안 함: 에이전트가 생존 신호를 멈췄습니다",
  },
  ladder: { en: "loss ladder at step", ko: "손실 단계" },
  readFrom: { en: "read from the vault", ko: "금고에서 읽음" },
  up: { en: "up", ko: "상승" },
  down: { en: "down", ko: "하락" },
  flat: { en: "flat", ko: "변동 없음" },
} as const satisfies Record<string, Bilingual>;

const METER: Readonly<Record<string, Bilingual>> = {
  "trades today": { en: "Trades today", ko: "오늘 거래 횟수" },
  "traded today": { en: "Traded today", ko: "오늘 거래 금액" },
  "cost today": { en: "Cost today", ko: "오늘 비용" },
  "loss today": { en: "Loss today", ko: "오늘 손실" },
};

function Signed({ value, decimals, symbol, lang }: { value: string; decimals: number; symbol: string; lang: Lang }) {
  const v = big(value);
  const cls = v > 0n ? "gain" : v < 0n ? "loss" : "flat";
  const glyph = v > 0n ? "▲" : v < 0n ? "▼" : "◇";
  const word = v > 0n ? T.up : v < 0n ? T.down : T.flat;
  return (
    <span className={`dm-figure signed ${cls}`}>
      <span aria-hidden="true">{glyph}</span> {formatUnits(v < 0n ? -v : v, decimals)} {symbol}{" "}
      <span className="word">{word[lang]}</span>
    </span>
  );
}

/** Seconds now, starting from the server's clock so the first render matches the server's HTML exactly. */
function useNow(serverNow: number): number {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/**
 * The fold is remembered in a cookie, so the server renders the card as the visitor left it and nothing moves when the
 * page comes alive. With no choice made, CSS folds it on a phone (`.auto`), again before any script runs.
 */

function writeFold(folded: boolean): void {
  document.cookie = `${FOLD_COOKIE}=${folded ? "1" : "0"}; path=/; max-age=31536000; samesite=lax`;
}

/** A reading older than this, or a stream that is not live, greys the figures and says how old they are. */

/**
 * `pinned` keeps the card at the top of the conversation as it scrolls, and lets it fold to one line: open on a desktop
 * and folded on a phone by default (PRODUCT 4.10), the choice remembered on this device.
 */
export function LiveCardView({
  serverNow,
  lang = "en",
  pinned = false,
  initialFold,
}: {
  serverNow: number;
  lang?: Lang;
  pinned?: boolean;
  /** The visitor's last choice, from the cookie; undefined when none was made. */
  initialFold?: boolean;
}) {
  const { card, status, error, busyUntil } = useLive();
  const now = useNow(serverNow);
  // the visitor's choice, or undefined for the default, which CSS draws; once running, the default is named (folded on a
  // phone) so the toggle and its label say what is shown. It draws the same, so nothing moves
  const [folded, setFolded] = useState<boolean | undefined>(initialFold);
  useEffect(() => {
    if (!pinned) return;
    setFolded((f) => f ?? window.matchMedia("(max-width: 759px)").matches);
  }, [pinned]);
  // the pinned card's height, published for the page's scroll padding: a control taking the keyboard's focus is scrolled
  // clear of the card, never left under it (WCAG 2.2 2.4.11)
  const cardRef = useRef<HTMLElement>(null);
  // the card is drawn only once read: the observer starts when it exists
  const hasCard = card !== null;
  useEffect(() => {
    const el = cardRef.current;
    if (!pinned || el === null) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--dm-pinned-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--dm-pinned-h");
    };
  }, [pinned, hasCard]);
  const toggle = () => {
    const next = !(folded ?? false);
    setFolded(next);
    writeFold(next);
  };
  if (!card) {
    return (
      <section className="card live-card" aria-busy="true" aria-label={T.card[lang]}>
        <p className="dm-source">{T.reading[lang]}</p>
      </section>
    );
  }
  const q = card.quoteDecimals;
  const sym = card.quoteSymbol;
  const age = Math.max(0, now - card.blockTime);
  const stale = !isFresh(card, status, error, now);
  const readAt = new Date(card.blockTime * 1_000).toISOString().slice(11, 19);
  const todayLine =
    card.today === null
      ? lang === "en"
        ? "today not yet valued"
        : "오늘 아직 평가 전"
      : `${big(card.today) > 0n ? "▲" : big(card.today) < 0n ? "▼" : "◇"} ${formatUnits(big(card.today) < 0n ? -big(card.today) : big(card.today), q)} ${lang === "en" ? "today" : "오늘"}`;
  const isFolded = pinned && folded === true;
  const state =
    card.state === "trading"
      ? T.trading
      : card.state === "paused"
        ? T.paused
        : card.state === "entries paused"
          ? T.entriesPaused
          : card.state === "agent stopped"
            ? T.agentStopped
            : T.expired;
  return (
    <section
      className={`card live-card${pinned ? " pinned" : ""}${pinned && folded === undefined ? " auto" : ""}${stale ? " is-stale" : ""}${isFolded ? " folded" : ""}`}
      aria-label={T.card[lang]}
      ref={cardRef}
    >
      {/* what a screen reader is told: the card's state as it changes, never its figures, which move every block */}
      <p className="sr-only" role="status">
        {stale ? (busyUntil ? T.liveBusy[lang] : T.liveStale[lang]) : state[lang]}
      </p>
      {pinned ? (
        <button type="button" className="fold" aria-expanded={!isFolded} onClick={toggle}>
          <span className="dm-figure">
            {formatUnits(big(card.equityAtPool), q)} {sym} · {todayLine}
          </span>
          <span aria-hidden="true">{isFolded ? "▾" : "▴"}</span>
          <span className="sr-only">
            {isFolded
              ? lang === "en"
                ? "Show the card"
                : "카드 펼치기"
              : lang === "en"
                ? "Fold the card"
                : "카드 접기"}
          </span>
        </button>
      ) : null}
      {stale ? (
        <p className="dm-source stale-note">
          {busyUntil
            ? lang === "en"
              ? `HSK Chain's public RPC asked us to wait. This block was read ${age} s ago; the next read is at ${new Date(busyUntil).toISOString().slice(11, 19)} UTC.`
              : `HSK Chain 공개 RPC가 잠시 기다려 달라고 했습니다. 이 블록은 ${age}초 전에 읽었고, 다음 읽기는 ${new Date(busyUntil).toISOString().slice(11, 19)} UTC입니다.`
            : status === "live"
              ? lang === "en"
                ? `Behind: this block was read ${age} s ago.`
                : `지연: 이 블록은 ${age}초 전에 읽었습니다.`
              : lang === "en"
                ? `Disconnected: last read ${readAt} UTC.`
                : `연결 끊김: 마지막 읽기 ${readAt} UTC.`}
        </p>
      ) : null}
      <div className="live-body" hidden={isFolded}>
        <header className="live-head">
          <span className={`stream ${status}`}>{T[status][lang]}</span>
          <span className="dm-source">
            {T.chain[lang]} {card.chainId} · {T.block[lang]} {Number(card.block).toLocaleString("en-US")} · {age}{" "}
            {T.ago[lang]}
          </span>
          {error && !busyUntil ? (
            <span className="dm-source stale">
              {T.failed[lang]} {error}
            </span>
          ) : null}
        </header>
        <div className="equity">
          <div>
            <span className="label">{T.atPool[lang]}</span>
            <span className="dm-figure big">
              {formatUnits(big(card.equityAtPool), q)} {sym}
            </span>
          </div>
          <div>
            <span className="label">{T.atWorld[lang]}</span>
            <span className="dm-figure big">
              {card.equityAtWorld === null ? T.notFresh[lang] : `${formatUnits(big(card.equityAtWorld), q)} ${sym}`}
            </span>
          </div>
          <div>
            <span className="label">{T.today[lang]}</span>
            {card.today === null ? (
              <span className="note">{card.todayNote?.[lang]}</span>
            ) : (
              <>
                <Signed value={card.today} decimals={q} symbol={sym} lang={lang} />
                <span className="dm-source">{T.twap[lang]}</span>
              </>
            )}
          </div>
        </div>
        {card.marksLine === null ? null : <p className="marks">{card.marksLine[lang]}</p>}
        {card.positions.length === 0 ? (
          <p className="empty">
            {T.noPositions[lang]} {formatUnits(big(card.cash), q)} {sym}.
          </p>
        ) : (
          <table className="positions">
            <thead>
              <tr>
                <th>{T.asset[lang]}</th>
                <th className="r">{T.held[lang]}</th>
                <th className="r">{T.paid[lang]}</th>
                <th className="r">{T.poolPrice[lang]}</th>
                <th className="r">{T.worldPrice[lang]}</th>
                <th className="r">{T.openPool[lang]}</th>
                <th className="r">{T.openWorld[lang]}</th>
              </tr>
            </thead>
            <tbody>
              {card.positions.map((p) => (
                <tr key={p.asset}>
                  <td>{p.symbol}</td>
                  <td className="r dm-figure">{formatUnits(big(p.qty), p.assetDecimals, 4)}</td>
                  <td className="r dm-figure">{formatUnits(big(p.cost), q)}</td>
                  <td className="r dm-figure">{formatPrice(price(p.poolPrice), p.assetDecimals, q)}</td>
                  <td className="r dm-figure">
                    {p.worldPrice ? formatPrice(price(p.worldPrice), p.assetDecimals, q) : T.stale[lang]}
                  </td>
                  <td className="r">
                    <Signed value={p.atPool.pnl} decimals={q} symbol={sym} lang={lang} />
                  </td>
                  <td className="r">
                    {p.atWorld ? <Signed value={p.atWorld.pnl} decimals={q} symbol={sym} lang={lang} /> : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <ul className="meters" aria-label={T.meters[lang]}>
          {card.meters.map((m) => {
            const used = big(m.used);
            const limit = big(m.limit);
            const share = limit > 0n ? Number((used * 1000n) / limit) / 10 : 0;
            const count = m.label === "trades today";
            return (
              <li key={m.label}>
                <span className="label">{METER[m.label]?.[lang] ?? m.label}</span>
                <span className="dm-figure">
                  {count
                    ? `${used} ${T.of[lang]} ${limit}`
                    : `${formatUnits(used, q)} ${T.of[lang]} ${formatUnits(limit, q)} ${sym}`}
                </span>
                <span className={`bar ${share >= 80 ? "near" : ""}`} aria-hidden="true">
                  <i style={{ width: `${Math.min(100, share)}%` }} />
                </span>
              </li>
            );
          })}
        </ul>
        <footer className="dm-source">
          {state[lang]}
          {card.ladderStep > 0 ? ` · ${T.ladder[lang]} ${card.ladderStep}` : ""} · {T.readFrom[lang]}{" "}
          {card.vault.slice(0, 6)}…{card.vault.slice(-4)}
        </footer>
      </div>
    </section>
  );
}
