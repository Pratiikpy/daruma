/**
 * What the status strip says (PRODUCT 4.1, PRD V14, V11), worked out from the live card alone so it can be tested
 * without a browser: the agent's heartbeat state, the limits line, and the one banner shown, in the product's order
 * of priority: halted, safe mode, trading blocked (with the reason), limits expiring within 3 days, low gas.
 */
import { formatUnits } from "./card";
import type { Bilingual, Lang } from "./i18n";

/** Below this, the agent's key cannot pay for a day of heartbeats and checkpoints at testnet gas. */
export const LOW_GAS_WEI = 5n * 10n ** 15n;
/** The banner warns when the limits run out within this long (PRODUCT 4.1). */
export const EXPIRY_WARN_S = 3 * 86_400;

export interface StripInput {
  readonly blockTime: number;
  readonly lastHeartbeat: number;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly strip: {
    readonly maxTradeQuote: bigint;
    readonly maxTradesPerDay: number;
    readonly dailyLossBps: number;
    readonly stopLossBps: number;
    readonly expiry: number;
    readonly heartbeatTimeout: number;
    readonly symbols: readonly string[];
    readonly paused: boolean;
    readonly entriesPaused: boolean;
    readonly roles: { readonly agent: string; readonly agentGas: bigint; readonly entriesPausedReason: string };
  };
}

export type Heartbeat =
  | { readonly kind: "none" }
  | { readonly kind: "no agent" }
  | { readonly kind: "alive"; readonly silent: number }
  | { readonly kind: "stopped"; readonly silent: number };

export interface Banner {
  readonly key: "halted" | "safe" | "blocked" | "expired" | "expiring" | "gas";
  readonly tone: "refuse" | "risk";
  readonly text: Bilingual;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** The reasons the app writes when it pauses new trades (`StatusStrip`), in Korean; any other reason is shown as written. */
const PAUSE_REASON_KO: Readonly<Record<string, string>> = {
  "by the owner": "소유자가 멈춤",
  "by the guardian": "가디언이 멈춤",
};

export function ago(s: number, lang: Lang): string {
  if (s < 90) return lang === "en" ? `${s} s ago` : `${s}초 전`;
  if (s < 5_400) return lang === "en" ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 60)}분 전`;
  if (s < 172_800) return lang === "en" ? `${Math.round(s / 3_600)} h ago` : `${Math.round(s / 3_600)}시간 전`;
  return lang === "en" ? `${Math.round(s / 86_400)} days ago` : `${Math.round(s / 86_400)}일 전`;
}

/**
 * The heartbeat as of `now`, by the vault's own dead-man rule (`VaultPricing.stopReason`): stopped once it is older
 * than the mandate's timeout, when a stop may be acted on by anyone (V11). The rule is off with a zero timeout, and
 * does not cover a vault with no agent key or one whose agent has never beaten.
 */
export function heartbeat(c: StripInput, now: number): Heartbeat {
  if (/^0x0{40}$/i.test(c.strip.roles.agent)) return { kind: "no agent" };
  if (c.lastHeartbeat === 0) return { kind: "none" };
  const silent = Math.max(0, now - c.lastHeartbeat);
  const timeout = c.strip.heartbeatTimeout;
  return timeout !== 0 && silent > timeout ? { kind: "stopped", silent } : { kind: "alive", silent };
}

export function heartbeatText(h: Heartbeat, lang: Lang): string {
  if (h.kind === "no agent") return lang === "en" ? "no agent key set" : "에이전트 키 없음";
  if (h.kind === "none") return lang === "en" ? "agent: no heartbeat yet" : "에이전트: 아직 생존 신호 없음";
  const a = ago(h.silent, lang);
  if (h.kind === "stopped")
    return lang === "en" ? `agent stopped: last heartbeat ${a}` : `에이전트 멈춤: 마지막 신호 ${a}`;
  return lang === "en" ? `agent alive, last heartbeat ${a}` : `에이전트 작동 중, 마지막 신호 ${a}`;
}

const pct = (bps: number): string => `${(bps / 100).toFixed(1)}%`;

/** Rule 3's limits line: what may be traded, how much, how often, and where it stops. */
export function limitsLine(c: StripInput, lang: Lang): string {
  const s = c.strip;
  const en = lang === "en";
  return [
    s.symbols.length > 0 ? s.symbols.join(", ") : en ? "no pool enabled" : "허용된 풀 없음",
    `${formatUnits(s.maxTradeQuote, c.quoteDecimals, 0)} ${c.quoteSymbol}/${en ? "trade" : "거래"}`,
    `${s.maxTradesPerDay}/${en ? "day" : "일"}`,
    `${en ? "stop after losing" : "손실 한도"} ${pct(s.dailyLossBps)}`,
    ...(s.stopLossBps > 0 ? [`${en ? "stop loss" : "손절"} ${pct(s.stopLossBps)}`] : []),
  ].join(" · ");
}

/** The one banner to show, or null; the highest in PRODUCT 4.1's order wins. */
export function banner(c: StripInput, now: number): Banner | null {
  const s = c.strip;
  if (s.paused)
    return {
      key: "halted",
      tone: "refuse",
      text: bi(
        "Halted: nothing trades until the owner resumes. Withdrawing still works.",
        "중지됨: 소유자가 재개할 때까지 거래하지 않습니다. 출금은 됩니다.",
      ),
    };
  const h = heartbeat(c, now);
  if (h.kind === "stopped")
    return {
      key: "safe",
      tone: "refuse",
      text: bi(
        `Safe mode: the agent's last heartbeat was ${ago(h.silent, "en")}, past the vault's ${Math.round(s.heartbeatTimeout / 60)}-minute limit, so anyone may now close an open position while the world price is fresh.`,
        `안전 모드: 에이전트의 마지막 신호가 ${ago(h.silent, "ko")}로 금고의 ${Math.round(s.heartbeatTimeout / 60)}분 한도를 넘어, 외부 가격이 최신이면 누구나 열린 포지션을 닫을 수 있습니다.`,
      ),
    };
  if (s.entriesPaused) {
    const why = s.roles.entriesPausedReason;
    const whyKo = PAUSE_REASON_KO[why] ?? why;
    return {
      key: "blocked",
      tone: "risk",
      text: bi(
        `New trades paused${why ? ` (${why})` : ""}; exits keep working.`,
        `신규 거래 멈춤${whyKo ? `(${whyKo})` : ""}. 청산은 계속됩니다.`,
      ),
    };
  }
  const left = s.expiry - c.blockTime;
  if (left <= 0)
    return {
      key: "expired",
      tone: "refuse",
      text: bi(
        "Your limits have expired: nothing trades until you renew them.",
        "한도 기간이 끝나 갱신할 때까지 거래하지 않습니다.",
      ),
    };
  if (left < EXPIRY_WARN_S) {
    const h2 = Math.ceil(left / 3_600);
    return {
      key: "expiring",
      tone: "risk",
      text: bi(`Your limits expire in ${h2} hours.`, `한도가 ${h2}시간 뒤에 끝납니다.`),
    };
  }
  if (s.roles.agentGas < LOW_GAS_WEI) {
    const g = formatUnits(s.roles.agentGas, 18, 4);
    return {
      key: "gas",
      tone: "risk",
      text: bi(
        `The agent's key holds ${g} HSK for gas: too little for a day of heartbeats.`,
        `에이전트 키의 가스용 HSK가 ${g}로 하루 생존 신호에 부족합니다.`,
      ),
    };
  }
  return null;
}
