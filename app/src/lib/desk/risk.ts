/**
 * The desk's risk panel (PRODUCT 4.4 item 7, PRD P6): how much of each limit is used, as a gauge with a word, and every
 * protection now in force with its reason and when it lifts. Each rule is the vault's own, read from the contracts:
 * the drawdown ladder (`VaultLedger._afterTradeRisk`: 4%, 6% and 10% below the high-water mark; the trade cap cut to
 * 75% and 50% for 6 and 12 hours, buying stopped at the third step until the owner resumes, `TradeGates`), the daily
 * loss latch (`EntriesPaused("DailyLoss")` for the rest of the vault's day), the cooldown between trades, the re-entry
 * wait after a stop (`positions.reentryAfter`), a pause of new trades with its reason, a halt, and the dead-man rule.
 */
import type { Mandate } from "../controls/mandate";
import type { Bilingual } from "../i18n";

export const LADDER: readonly { readonly bps: number; readonly capBps: number; readonly coolOffS: number | null }[] = [
  { bps: 400, capBps: 7_500, coolOffS: 6 * 3_600 },
  { bps: 600, capBps: 5_000, coolOffS: 12 * 3_600 },
  { bps: 1_000, capBps: 0, coolOffS: null },
];

export interface RiskInput {
  readonly now: number;
  /** The vault's value at its TWAP valuation; null when it cannot be valued just now. */
  readonly nav: bigint | null;
  readonly mandate: Mandate;
  readonly day: number;
  readonly dayTrades: number;
  readonly dayStartNav: bigint;
  readonly hwmNav: bigint;
  readonly lossDay: number;
  readonly ladderStep: number;
  readonly ladderUntil: number;
  readonly lastTradeAt: number;
  readonly paused: boolean;
  readonly entriesPaused: boolean;
  readonly entriesPausedReason: string;
  readonly deadMan: boolean;
  readonly positions: readonly {
    readonly symbol: string;
    /** At the pool's price, quote units. */
    readonly value: bigint;
    readonly reentryAfter: number;
  }[];
}

export type Level = "within" | "near" | "at";

export interface Gauge {
  readonly key: string;
  readonly name: Bilingual;
  readonly used: bigint;
  readonly limit: bigint;
  /** "quote" amounts, a "count", or basis points ("bps"). */
  readonly unit: "quote" | "count" | "bps";
  readonly level: Level;
}

export interface Protection {
  readonly key: string;
  readonly what: Bilingual;
  readonly why: Bilingual;
  /** When it lifts on its own, unix seconds; null when only the owner lifts it. */
  readonly until: number | null;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** Near at 80% of a limit, at it from 100% (DESIGN 5: "near the limit" carries "!" and a word). */
function level(used: bigint, limit: bigint): Level {
  if (limit === 0n) return used > 0n ? "at" : "within";
  if (used >= limit) return "at";
  return used * 10n >= limit * 8n ? "near" : "within";
}

export function gauges(x: RiskInput): Gauge[] {
  const out: Gauge[] = [];
  const m = x.mandate;
  if (x.nav !== null) {
    const assetCap = (x.nav * BigInt(m.maxAssetBps)) / 10_000n;
    for (const p of x.positions) {
      out.push({
        key: `asset:${p.symbol}`,
        name: bi(`${p.symbol} exposure`, `${p.symbol} 노출`),
        used: p.value,
        limit: assetCap,
        unit: "quote",
        level: level(p.value, assetCap),
      });
    }
    const total = x.positions.reduce((s, p) => s + p.value, 0n);
    const investable = (x.nav * BigInt(10_000 - m.minCashBps)) / 10_000n;
    out.push({
      key: "total",
      name: bi("Total exposure", "총 노출"),
      used: total,
      limit: investable,
      unit: "quote",
      level: level(total, investable),
    });
  }
  out.push({
    key: "trades",
    name: bi("Trades used today", "오늘 쓴 거래 횟수"),
    used: BigInt(x.dayTrades),
    limit: BigInt(m.maxTradesPerDay),
    unit: "count",
    level: level(BigInt(x.dayTrades), BigInt(m.maxTradesPerDay)),
  });
  if (x.nav !== null && x.dayStartNav > 0n) {
    const lost = x.dayStartNav > x.nav ? x.dayStartNav - x.nav : 0n;
    const budget = (x.dayStartNav * BigInt(m.dailyLossBps)) / 10_000n;
    out.push({
      key: "loss",
      name: bi("Loss budget used today", "오늘 쓴 손실 한도"),
      used: lost,
      limit: budget,
      unit: "quote",
      level: level(lost, budget),
    });
  }
  if (x.nav !== null && x.hwmNav > 0n) {
    const dd = x.hwmNav > x.nav ? ((x.hwmNav - x.nav) * 10_000n) / x.hwmNav : 0n;
    const top = BigInt(LADDER[2]?.bps ?? 1_000);
    out.push({
      key: "drawdown",
      name: bi(`Drawdown against the ladder (step ${x.ladderStep} of 3)`, `사다리 대비 하락(3단계 중 ${x.ladderStep})`),
      used: dd,
      limit: top,
      unit: "bps",
      level: level(dd, top),
    });
  }
  return out;
}

export function protections(x: RiskInput): Protection[] {
  const out: Protection[] = [];
  const m = x.mandate;
  const dayEnd = (x.day + 1) * 86_400;
  if (x.paused) {
    out.push({
      key: "halted",
      what: bi("Halted: nothing trades", "중지: 아무것도 거래하지 않음"),
      why: bi("the owner or the guardian halted the vault", "소유자나 가디언이 금고를 중지함"),
      until: null,
    });
  }
  if (x.ladderStep > 0) {
    const step = LADDER[x.ladderStep - 1];
    const pct = (b: number) => `${(b / 100).toFixed(0)}%`;
    out.push(
      x.ladderStep === 3
        ? {
            key: "ladder",
            what: bi("No new buys until the owner resumes", "소유자가 재개할 때까지 신규 매수 없음"),
            why: bi(
              `the vault fell ${pct(step?.bps ?? 1_000)} or more below its high`,
              `금고가 최고점보다 ${pct(step?.bps ?? 1_000)} 이상 하락함`,
            ),
            until: null,
          }
        : {
            key: "ladder",
            what: bi(`Trade size cut to ${pct(step?.capBps ?? 0)}`, `거래 크기를 ${pct(step?.capBps ?? 0)}로 줄임`),
            why: bi(
              `the vault fell ${pct(step?.bps ?? 0)} or more below its high`,
              `금고가 최고점보다 ${pct(step?.bps ?? 0)} 이상 하락함`,
            ),
            until: x.ladderUntil,
          },
    );
  }
  if (x.lossDay === x.day && x.lossDay !== 0) {
    out.push({
      key: "dailyLoss",
      what: bi("No new buys for the rest of the day", "오늘 남은 시간 동안 신규 매수 없음"),
      why: bi(
        `the day's loss passed ${(m.dailyLossBps / 100).toFixed(1)}% of its opening value`,
        `오늘 손실이 시작 가치의 ${(m.dailyLossBps / 100).toFixed(1)}%를 넘음`,
      ),
      until: dayEnd,
    });
  }
  if (x.dayTrades >= m.maxTradesPerDay) {
    out.push({
      key: "tradesUsed",
      what: bi("No more trades today", "오늘은 더 이상 거래 없음"),
      why: bi(`all ${m.maxTradesPerDay} trades of the day are used`, `오늘의 거래 ${m.maxTradesPerDay}회를 모두 씀`),
      until: dayEnd,
    });
  }
  const cooledAt = x.lastTradeAt + m.cooldown;
  if (x.lastTradeAt > 0 && m.cooldown > 0 && x.now < cooledAt) {
    out.push({
      key: "cooldown",
      what: bi("Waiting between trades", "거래 간 대기"),
      why: bi(
        `the limits ask for ${Math.round(m.cooldown / 60)} min between trades`,
        `한도가 거래 사이 ${Math.round(m.cooldown / 60)}분을 요구함`,
      ),
      until: cooledAt,
    });
  }
  for (const p of x.positions) {
    if (p.reentryAfter > x.now) {
      out.push({
        key: `reentry:${p.symbol}`,
        what: bi(`No re-buying ${p.symbol}`, `${p.symbol} 재매수 없음`),
        why: bi("a stop closed it; the vault waits before buying it again", "손절로 닫혀 금고가 다시 사기 전에 기다림"),
        until: p.reentryAfter,
      });
    }
  }
  if (x.entriesPaused) {
    const reason = x.entriesPausedReason;
    const known: Readonly<Record<string, Bilingual>> = {
      DailyLoss: bi("the day's loss limit was reached", "하루 손실 한도에 도달함"),
      "by the owner": bi("the owner paused them", "소유자가 멈춤"),
      "by the guardian": bi("the guardian paused them", "가디언이 멈춤"),
    };
    out.push({
      key: "entries",
      what: bi("New trades paused; exits keep working", "신규 거래 멈춤, 청산은 계속"),
      why: known[reason] ?? bi(reason || "no reason recorded", reason || "기록된 이유 없음"),
      until: null,
    });
  }
  if (x.deadMan) {
    out.push({
      key: "deadMan",
      what: bi("Anyone may close an open position", "누구나 열린 포지션을 닫을 수 있음"),
      why: bi(
        `the agent has been silent longer than its ${Math.round(m.heartbeatTimeout / 60)} min limit`,
        `에이전트가 ${Math.round(m.heartbeatTimeout / 60)}분 한도보다 오래 응답 없음`,
      ),
      until: null,
    });
  }
  return out;
}
