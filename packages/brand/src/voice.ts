/**
 * The words that must never vary: the fixed safety sentences (PRODUCT 6.3 and 5.6), the states of a transaction in
 * the user's words, and the glyph and word that go with every coloured verdict (rule 6: never colour alone).
 *
 * Korean lines keep every number of the English line exactly (`test/brand.test.ts`); placeholders in braces are
 * filled by the app with the same values in both languages.
 */
import type { Lang } from "./mascot.js";

export type Bilingual = Readonly<Record<Lang, string>>;

export const FIXED = {
  nothingSent: { en: "Nothing was sent.", ko: "아무것도 보내지 않았습니다." },
  proposalExpired: { en: "This proposal expired.", ko: "이 제안은 만료되었습니다." },
  chainUnreachable: {
    en: "I could not reach HSK Chain. Nothing was sent.",
    ko: "HSK Chain에 연결하지 못했습니다. 아무것도 보내지 않았습니다.",
  },
  priceMoved: {
    en: "The price moved more than your limit allows. I did not trade.",
    ko: "가격이 한도보다 더 많이 움직였습니다. 거래하지 않았습니다.",
  },
  aboveTradeLimit: {
    en: "This would be above your limit of {limit} USDT a trade. I can do {limit}, or you can change the limit.",
    ko: "거래당 한도 {limit} USDT를 넘습니다. {limit} USDT로 할 수 있고, 한도를 바꿀 수도 있습니다.",
  },
  refusedByTradesPerDay: {
    en: "I did not buy {asset}. The limit on trades per day stopped it ({used} of {max} used). Nothing was sent.",
    ko: "{asset}을(를) 사지 않았습니다. 하루 거래 횟수 한도에 걸렸습니다({max}회 중 {used}회 사용). 아무것도 보내지 않았습니다.",
  },
  firstWatch: {
    en: "I am watching {pools} pools. Nothing has been traded yet.",
    ko: "풀 {pools}개를 지켜보고 있습니다. 아직 거래한 것은 없습니다.",
  },
  agentCannot: {
    en: "It can swap inside your limits. It cannot withdraw or send your funds anywhere.",
    ko: "한도 안에서 교환만 할 수 있습니다. 자금을 인출하거나 다른 곳으로 보낼 수 없습니다.",
  },
  shortRecord: {
    en: "A record this short cannot separate skill from luck.",
    ko: "이렇게 짧은 기록으로는 실력과 운을 구분할 수 없습니다.",
  },
  fundsUnaffected: {
    en: "I could not load the conversation. Your funds and limits are unaffected.",
    ko: "대화를 불러오지 못했습니다. 자금과 한도에는 영향이 없습니다.",
  },
} as const satisfies Readonly<Record<string, Bilingual>>;

/** A transaction's state, in the user's words (PRODUCT 6.3). */
export const TX_STATES = {
  sending: { en: "Sending", ko: "보내는 중" },
  waiting: { en: "Waiting for the network", ko: "네트워크 응답 대기 중" },
  confirmed: { en: "Confirmed", ko: "확인됨" },
  final: { en: "Final", ko: "확정됨" },
  failed: { en: "Failed", ko: "실패" },
  checking: {
    en: "Checking: the network did not answer; I am checking whether it went through and I will not send it again until I know",
    ko: "확인 중: 네트워크가 응답하지 않았습니다. 처리되었는지 확인하며, 확인될 때까지 다시 보내지 않습니다",
  },
} as const satisfies Readonly<Record<string, Bilingual>>;

/** A verdict is a glyph, a word and a colour role, always all three. */
export interface Verdict {
  readonly glyph: string;
  readonly word: Bilingual;
  readonly role: "gain" | "loss" | "allow" | "refuse" | "risk" | "muted";
}

export const VERDICTS: Readonly<Record<string, Verdict>> = {
  gain: { glyph: "▲", word: { en: "up", ko: "상승" }, role: "gain" },
  loss: { glyph: "▼", word: { en: "down", ko: "하락" }, role: "loss" },
  traded: { glyph: "✓", word: { en: "Traded", ko: "거래함" }, role: "allow" },
  allowed: { glyph: "✓", word: { en: "Allowed", ko: "허용" }, role: "allow" },
  refused: { glyph: "✕", word: { en: "Refused", ko: "거부" }, role: "refuse" },
  held: { glyph: "◇", word: { en: "Held", ko: "보유" }, role: "muted" },
  skipped: { glyph: "○", word: { en: "Skipped", ko: "건너뜀" }, role: "muted" },
  warning: { glyph: "!", word: { en: "Near the limit", ko: "한도 근접" }, role: "risk" },
};

/** Fill `{name}` placeholders; a missing value is an error, never a blank. */
export function say(line: Bilingual, lang: Lang, values: Readonly<Record<string, string | number>> = {}): string {
  return line[lang].replace(/\{(\w+)\}/g, (_, k: string) => {
    if (!(k in values)) throw new Error(`missing value for {${k}}`);
    return String(values[k]);
  });
}
