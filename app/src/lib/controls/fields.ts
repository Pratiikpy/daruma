/**
 * Each mandate field as the owner reads it on a proposal card: its name in both languages, its value in its own unit
 * (an amount of the quote token, a percentage, a wait, a count), and the same value read back from what the owner types
 * when adjusting a proposal. Every field maps to one vault value (PRD C6).
 */
import type { Field, Mandate } from "./mandate";
import { toUnits, type Bilingual } from "./proposal";

export type Unit = "quote" | "bps" | "seconds" | "count" | "bool" | "time";

export const UNIT: Readonly<Record<Field, Unit>> = {
  expiry: "time",
  maxTradeQuote: "quote",
  dailyNotionalQuote: "quote",
  dailyCostQuote: "quote",
  maxTradesPerDay: "count",
  cooldown: "seconds",
  maxAssetBps: "bps",
  minCashBps: "bps",
  maxSlippageBps: "bps",
  maxSpotTwapBps: "bps",
  maxRefDevBps: "bps",
  maxImpactBps: "bps",
  dailyLossBps: "bps",
  minTradeProbBps: "bps",
  stopLossBps: "bps",
  trailingBps: "bps",
  maxHolding: "seconds",
  takeProfitBps: "bps",
  exitSlipBps: "bps",
  twapWindow: "seconds",
  heartbeatTimeout: "seconds",
  closeOnHalt: "bool",
};

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export const LABEL: Readonly<Record<Field, Bilingual>> = {
  expiry: bi("Limits valid until", "한도 유효 기한"),
  maxTradeQuote: bi("Largest trade", "한 번 최대 거래"),
  dailyNotionalQuote: bi("Daily trading total", "하루 거래 총액"),
  dailyCostQuote: bi("Daily cost limit", "하루 비용 한도"),
  maxTradesPerDay: bi("Trades per day", "하루 거래 횟수"),
  cooldown: bi("Wait between trades", "거래 사이 대기"),
  maxAssetBps: bi("Most in one asset", "한 자산 최대 비중"),
  minCashBps: bi("Cash kept", "현금 유지"),
  maxSlippageBps: bi("Largest slippage", "최대 슬리피지"),
  maxSpotTwapBps: bi("Largest gap from the recent average", "최근 평균과의 최대 차이"),
  maxRefDevBps: bi("Largest gap from the world price", "외부 가격과의 최대 차이"),
  maxImpactBps: bi("Largest price impact", "최대 가격 영향"),
  dailyLossBps: bi("Daily loss limit", "하루 손실 한도"),
  minTradeProbBps: bi("Least confidence to trade", "거래 최소 확신도"),
  stopLossBps: bi("Stop loss", "손절"),
  trailingBps: bi("Trailing stop", "트레일링 스탑"),
  maxHolding: bi("Longest holding", "최대 보유 기간"),
  takeProfitBps: bi("Take profit", "익절"),
  exitSlipBps: bi("Exit slippage", "청산 슬리피지"),
  twapWindow: bi("Average price window", "평균 가격 구간"),
  heartbeatTimeout: bi("Agent silence before stops act", "손절 작동 전 에이전트 무응답 시간"),
  closeOnHalt: bi("Close positions on a halt", "중지 시 포지션 청산"),
};

export interface Display {
  readonly decimals: number;
  readonly symbol: string;
}

function fixed(x: bigint, decimals: number, places: number): string {
  const unit = 10n ** BigInt(decimals);
  const scale = 10n ** BigInt(places);
  const v = (x * scale) / unit;
  const whole = v / scale;
  const frac = (v % scale).toString().padStart(places, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

/** A field's value in its own unit, for the card. An exit rule at zero reads "off". */
export function show(field: Field, value: Mandate[Field], d: Display, lang: "en" | "ko"): string {
  const u = UNIT[field];
  if (u === "bool") return value ? (lang === "en" ? "yes" : "예") : lang === "en" ? "no" : "아니요";
  const n = BigInt(value as bigint | number);
  const off =
    n === 0n && ["stopLossBps", "trailingBps", "takeProfitBps", "maxHolding", "heartbeatTimeout"].includes(field);
  if (off) return lang === "en" ? "off" : "꺼짐";
  switch (u) {
    case "quote":
      return `${fixed(n, d.decimals, d.decimals > 6 ? 6 : d.decimals)} ${d.symbol}`;
    case "bps":
      return `${fixed(n, 2, 2)}%`;
    case "count":
      return n.toString();
    case "time":
      return new Date(Number(n) * 1000).toISOString().slice(0, 10);
    case "seconds": {
      const s = Number(n);
      if (s % 3600 === 0) return lang === "en" ? `${s / 3600} h` : `${s / 3600}시간`;
      if (s % 60 === 0) return lang === "en" ? `${s / 60} min` : `${s / 60}분`;
      return lang === "en" ? `${s} s` : `${s}초`;
    }
  }
}

/** What the owner typed for a field, in the unit the card shows, back to the vault's value; null if it does not read. */
export function read(field: Field, text: string, d: Display): Mandate[Field] | null {
  const t = text
    .trim()
    .replace(/,/g, "")
    .replace(/\s*(usdt|usdc|%|퍼센트|min|분|h|시간|s|초)$/i, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  switch (UNIT[field]) {
    case "quote":
      return toUnits(t, d.decimals);
    case "bps": {
      const b = toUnits(t, 2);
      return b === null || b > 10_000n ? null : Number(b);
    }
    case "count":
      return t.includes(".") ? null : Number(t);
    case "seconds": {
      // the card shows whole hours or minutes when it can; a bare number is read in the unit the owner typed after it
      const unit = /(h|시간)$/i.test(text.trim()) ? 3600 : /(min|분)$/i.test(text.trim()) ? 60 : 1;
      const v = Number(t) * unit;
      return Number.isInteger(v) ? v : null;
    }
    default:
      return null;
  }
}
