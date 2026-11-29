/**
 * The proof screen's words and figures (Z1), from the decision book as read (`server/proof.ts`). Every number is a view
 * of the book or the vault, or arithmetic on one written out here: a price from a tick through the pool's own formula,
 * a squared error from basis points squared, a cap from the mandate's largest trade and the tier.
 */
import { formatPrice, formatUnits, priceAtTick } from "./card";
import type { Bilingual, Lang } from "./i18n";
import { ago } from "./strip";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** Below this many settled decisions, a record cannot tell skill from luck (PRODUCT 4.7 item 5). */
export const SKILL_SAMPLE = 30;
/** What always saying 50% scores: the line a forecaster has to beat. */
export const COIN_FLIP_BRIER_BPS = 2_500;

export interface NoteIn {
  readonly above: boolean;
  readonly levelTick: number;
  readonly probBps: number;
  readonly horizon: number;
  readonly trade: boolean;
}
export interface PoolIn {
  readonly symbol: string;
  readonly decimals: number;
  readonly assetIsToken0: boolean;
}
export interface SettledIn {
  readonly poolOutcome: boolean;
  readonly poolTick: number;
  readonly refOutcome: boolean;
  readonly refTick: number;
  readonly refFresh: boolean;
  readonly late: boolean;
  readonly squaredErrorBps2: number;
}

/** The asset's price at a tick, in the quote token, as the pool's own formula gives it. */
export function tickPrice(tick: number, pool: PoolIn, quoteDecimals: number): string {
  return formatPrice(priceAtTick(tick, pool.assetIsToken0), pool.decimals, quoteDecimals, 4);
}

const pct = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
const utc = (t: number): string => `${new Date(t * 1_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const minutes = (s: number, lang: Lang): string =>
  s % 3_600 === 0
    ? lang === "en"
      ? `${s / 3_600} h`
      : `${s / 3_600}시간`
    : lang === "en"
      ? `${Math.round(s / 60)} min`
      : `${Math.round(s / 60)}분`;

/**
 * Which way the claim points in the quote's terms. The note's `above` is about the pool's tick, and a tick is the
 * price of token0 in token1: when the asset is token1, a higher tick is a lower asset price, so the direction flips.
 * The tie belongs to "not above" (`DecisionBook.Note`), so the strict side follows `above`.
 */
export function claimSide(above: boolean, assetIsToken0: boolean): "above" | "below" | "atOrBelow" | "atOrAbove" {
  if (above) return assetIsToken0 ? "above" : "below";
  return assetIsToken0 ? "atOrBelow" : "atOrAbove";
}

const SIDE: Readonly<Record<ReturnType<typeof claimSide>, Bilingual>> = {
  above: bi("above", "위에서"),
  below: bi("below", "아래에서"),
  atOrBelow: bi("at or below", "이하에서"),
  atOrAbove: bi("at or above", "이상에서"),
};

/** The note as one sentence: the decision, the claim it rests on, when it is measured and the stated probability. */
export function noteSentence(
  note: NoteIn,
  pool: PoolIn,
  quote: { readonly symbol: string; readonly decimals: number },
  committedAt: number,
  lang: Lang,
): string {
  const level = `${tickPrice(note.levelTick, pool, quote.decimals)} ${quote.symbol}`;
  const at = utc(committedAt + note.horizon);
  const side = SIDE[claimSide(note.above, pool.assetIsToken0)][lang];
  if (lang === "en")
    return `${note.trade ? "Traded" : "Refused to trade"}. The claim: ${pool.symbol}'s average price on the pool ends ${side} ${level} at ${at} (${minutes(note.horizon, "en")} after the commitment), with a stated probability of ${pct(note.probBps)}.`;
  return `${note.trade ? "거래함" : "거래 거절"}. 주장: 풀의 ${pool.symbol} 평균 가격이 ${at}(약속 후 ${minutes(note.horizon, "ko")})에 ${level} ${side} 끝난다, 밝힌 확률 ${pct(note.probBps)}.`;
}

/** The outcome on both prices, and what the decision added to the score. */
export function outcomeLines(
  s: SettledIn,
  pool: PoolIn | null,
  quoteDecimals: number,
  quoteSymbol: string,
  lang: Lang,
): readonly string[] {
  const price = (t: number) => (pool === null ? null : `${tickPrice(t, pool, quoteDecimals)} ${quoteSymbol}`);
  const yes = (b: boolean) => (lang === "en" ? (b ? "came true" : "did not come true") : b ? "맞음" : "틀림");
  const p = price(s.poolTick);
  const r = price(s.refTick);
  const lines = [
    lang === "en"
      ? `On the pool's average${p === null ? "" : ` (${p})`}: ${yes(s.poolOutcome)}.`
      : `풀 평균 기준${p === null ? "" : `(${p})`}: ${yes(s.poolOutcome)}.`,
    s.refFresh
      ? lang === "en"
        ? `On the world reference${r === null ? "" : ` (${r})`}: ${yes(s.refOutcome)}.`
        : `시장 기준 가격${r === null ? "" : `(${r})`}: ${yes(s.refOutcome)}.`
      : lang === "en"
        ? "The world reference was stale at settlement, so only the pool's average counts."
        : "정산 때 시장 기준 가격이 오래되어 풀 평균만 셉니다.",
    lang === "en"
      ? `Squared error ${brier(s.squaredErrorBps2 / 10_000)}${s.late ? "; settled late" : ""}.`
      : `제곱 오차 ${brier(s.squaredErrorBps2 / 10_000)}${s.late ? "; 늦게 정산됨" : ""}.`,
  ];
  return lines;
}

/** A Brier figure from basis points of 1. */
export function brier(bps: number): string {
  return (bps / 10_000).toFixed(4);
}

export const UNREVEALED: Bilingual = bi(
  "Never revealed: the book scored it as the worst possible forecast, so hiding a decision cannot help the record.",
  "끝내 공개되지 않음: 장부가 가능한 가장 나쁜 예측으로 점수를 매겼습니다. 결정을 숨겨도 기록에 도움이 되지 않습니다.",
);

/**
 * How often the stated probability leaned the right way: above 50% and the claim came true on the pool's average,
 * or below 50% and it did not. A 50% statement leans neither way and is not counted.
 */
export function rightCount(
  ds: readonly { readonly note: NoteIn | null; readonly settled: SettledIn | null; readonly status: string }[],
): { readonly right: number; readonly called: number } {
  let right = 0;
  let called = 0;
  for (const d of ds) {
    if (d.status !== "settled" || d.note === null || d.settled === null || d.note.probBps === 5_000) continue;
    called += 1;
    if (d.note.probBps > 5_000 === d.settled.poolOutcome) right += 1;
  }
  return { right, called };
}

/** The calibration in words: the score against a coin flip, and whether the sample can say anything yet. */
export function calibrationLines(
  c: { readonly brierBps: number; readonly covered: number; readonly settledTotal: number },
  lang: Lang,
): readonly string[] {
  if (c.covered === 0)
    return [
      lang === "en" ? "No decision has settled yet, so there is no score." : "아직 정산된 결정이 없어 점수가 없습니다.",
    ];
  const better = c.brierBps < COIN_FLIP_BRIER_BPS;
  const out = [
    lang === "en"
      ? `Brier score ${brier(c.brierBps)} over ${c.covered === 1 ? "the one settled decision" : `the last ${c.covered} settled decisions`}; always saying 50% scores ${brier(COIN_FLIP_BRIER_BPS)}, so it is ${c.brierBps === COIN_FLIP_BRIER_BPS ? "level with" : better ? "better than" : "worse than"} a coin flip. Lower is better.`
      : `최근 정산된 결정 ${c.covered}건의 브라이어 점수 ${brier(c.brierBps)}. 항상 50%라고 말하면 ${brier(COIN_FLIP_BRIER_BPS)}이므로 동전 던지기${c.brierBps === COIN_FLIP_BRIER_BPS ? "와 같습니다" : better ? "보다 낫습니다" : "보다 나쁩니다"}. 낮을수록 좋습니다.`,
  ];
  if (c.settledTotal < SKILL_SAMPLE)
    out.push(
      lang === "en"
        ? `With ${c.settledTotal} settled, the sample is too small to tell skill from luck.`
        : `정산 ${c.settledTotal}건으로는 실력과 운을 가릴 수 없습니다.`,
    );
  return out;
}

/** The size tier the record earns and the largest trade it allows, in the book's own terms. */
export function tierLine(
  t: {
    readonly sizeTierBps: number;
    readonly settledTotal: number;
    readonly coldStartCount: number;
    readonly maxTradeQuote: bigint;
    readonly quoteDecimals: number;
    readonly quoteSymbol: string;
  },
  lang: Lang,
): string {
  const cap = `${formatUnits((t.maxTradeQuote * BigInt(t.sizeTierBps)) / 10_000n, t.quoteDecimals)} ${t.quoteSymbol}`;
  const share = pct(t.sizeTierBps);
  if (t.settledTotal < t.coldStartCount)
    return lang === "en"
      ? `Probation: until ${t.coldStartCount} decisions have settled (${t.settledTotal} so far), the agent may use ${share} of your largest trade, at most ${cap}.`
      : `수습 기간: 결정 ${t.coldStartCount}건이 정산될 때까지(지금 ${t.settledTotal}건) 에이전트는 최대 거래의 ${share}, 최대 ${cap}만 쓸 수 있습니다.`;
  if (t.sizeTierBps === 0)
    return lang === "en"
      ? "The record is worse than every tier allows, so the vault lets the agent trade nothing until it improves."
      : "기록이 모든 등급 기준보다 나빠, 나아질 때까지 금고가 에이전트의 거래를 허용하지 않습니다.";
  return lang === "en"
    ? `This record earns ${share} of your largest trade: at most ${cap} a trade.`
    : `이 기록으로 최대 거래의 ${share}, 거래당 최대 ${cap}을 쓸 수 있습니다.`;
}

/** The agent's heartbeat and the oldest decision still waiting to settle. */
export function livenessLines(
  l: {
    readonly lastHeartbeat: number;
    readonly heartbeatTimeout: number;
    readonly oldestOpen: { readonly id: number; readonly committedAt: number } | null;
  },
  now: number,
  lang: Lang,
): readonly string[] {
  const beat =
    l.lastHeartbeat === 0
      ? lang === "en"
        ? "The agent has never sent a heartbeat."
        : "에이전트가 생존 신호를 보낸 적이 없습니다."
      : `${lang === "en" ? "Last heartbeat" : "마지막 생존 신호"} ${ago(Math.max(0, now - l.lastHeartbeat), lang)}${
          l.heartbeatTimeout > 0 && now - l.lastHeartbeat > l.heartbeatTimeout
            ? lang === "en"
              ? ", past the vault's limit: anyone may close open positions."
              : ", 금고 한도를 넘음: 누구나 열린 포지션을 닫을 수 있습니다."
            : "."
        }`;
  const open =
    l.oldestOpen === null
      ? lang === "en"
        ? "Every decision is settled."
        : "모든 결정이 정산되었습니다."
      : lang === "en"
        ? `Oldest unsettled: decision #${l.oldestOpen.id}, committed ${ago(Math.max(0, now - l.oldestOpen.committedAt), lang)}.`
        : `가장 오래된 미정산: 결정 #${l.oldestOpen.id}, ${ago(Math.max(0, now - l.oldestOpen.committedAt), lang)} 약속.`;
  return [beat, open];
}
