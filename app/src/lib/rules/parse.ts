/**
 * A rule said in plain English or Korean, read with no model (HUMAN 14, PRD T4 and T9): "buy 20 USDT of WHSK under
 * 0.015", "sell 0.05 WHSK above 70", "buy 200 USDT of WHSK over a week", "WHSK를 0.015 이하에서 20 USDT 매수".
 *
 * The parser reads what was said and nothing else: a side, the assets named, one amount with the unit it was written in,
 * one price or one margin, and how long. It never fills a gap with a guess that changes the money: an amount without a
 * unit, two different amounts, a recurring buy ("10 USDT every day") and a price on the wrong side for the order are
 * refused in plain words. Defaults that the owner sees on the card (the end date, the margin of a plan with no price) are
 * applied later, by `buildRule`, which also knows the pools.
 */
import { expandScales, normalise, readNumber } from "../controls/parse";
import type { Bilingual } from "../i18n";
import type { Side } from "./types";

export interface RuleDraft {
  readonly side: Side;
  /** Words that may name the asset, the likeliest first, upper case. */
  readonly symbols: readonly string[];
  /** The amount as written: its number and the unit it was written in ("none" when it had none). */
  readonly amount: {
    readonly value: string;
    readonly unit: "quote" | "asset" | "none";
    /** The quote word used ("usdt", "dollar", …), when the unit is the quote. */
    readonly quoteWord: string | null;
  } | null;
  /** The price limit said, in whole quote units per whole asset. */
  readonly price: string | null;
  /** A margin from today's pool price, in percent; worse is looser for the owner (a buy pays more, a sell takes less). */
  readonly margin: { readonly percent: string; readonly worse: boolean } | null;
  /** Spread over this many seconds. */
  readonly planSeconds: number | null;
  /** The number of pieces said, when one was. */
  readonly slices: number | null;
  /** The rule is a plan sliced over time. */
  readonly sliced: boolean;
  /** How long the rule stays valid, when said. */
  readonly validSeconds: number | null;
  /** The owner's words, kept with the rule. */
  readonly text: string;
}

export type RuleRead =
  | { readonly kind: "none" }
  | { readonly kind: "draft"; readonly draft: RuleDraft }
  | { readonly kind: "refused"; readonly reason: Bilingual };

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const NONE: RuleRead = { kind: "none" };
const refuse = (en: string, ko: string): RuleRead => ({ kind: "refused", reason: bi(en, ko) });

const PRELUDE = String.raw`(?:(?:please|pls|kindly|can you|could you|would you|will you|i want to|i wanna|i'd like to|i would like to|i need to|let's|lets|then|and|also|now)\s+)*`;
const SIDE_EN = new RegExp(String.raw`^${PRELUDE}(buy|sell)\b`);
const BUY_KO = /매수|구매|사\s?(?:줘|주세요|라|자|달라)|사고\s?싶/;
const SELL_KO = /매도|팔\s?(?:아|라|자|아줘|아주세요)|팔고\s?싶/;
const KO_NEGATED = /하지\s?마|그만|취소|멈춰|중지|말고|않/;

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  second: 1,
  sec: 1,
  minute: 60,
  min: 60,
  hour: 3_600,
  hr: 3_600,
  day: 86_400,
  week: 604_800,
  month: 2_592_000,
};
const EN_UNIT = String.raw`(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?)`;
const NUM_W = String.raw`\d+(?:\.\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|twenty`;

const span = (lead: string): RegExp =>
  new RegExp(
    String.raw`\b(?:${lead})\s+(?:the\s+(?:next|coming|following)\s+(?<u1>${EN_UNIT})|(?<n>${NUM_W})\s*(?<u2>${EN_UNIT}))\b`,
    "g",
  );
/** "over a week": a plan sliced over time. */
const PLAN_EN = span(String.raw`over|across|during|throughout|spread(?:ing)?(?:\s+out)?\s+(?:over|across)`);
/** "for 3 days": how long the rule stays valid. */
const VALID_EN = span(String.raw`for|valid for|good for|expires? in|expiring in|lasting|within|in`);

const KO_WORD_SECONDS: Readonly<Record<string, number>> = {
  일주일: 604_800,
  이주일: 1_209_600,
  하루: 86_400,
  한달: 2_592_000,
  한주: 604_800,
  사흘: 259_200,
  이틀: 172_800,
  열흘: 864_000,
};
const KO_WORD = /(일주일|이주일|하루|한\s?달|한\s?주|사흘|이틀|열흘)\s*(?:동안|간|안에|내|에\s?걸쳐|걸쳐)/g;
const KO_UNIT_SECONDS: Readonly<Record<string, number>> = {
  초: 1,
  분: 60,
  시간: 3_600,
  일: 86_400,
  주일: 604_800,
  주: 604_800,
  개월: 2_592_000,
  달: 2_592_000,
};
const KO_NUM = /(\d+(?:\.\d+)?)\s*(초|분|시간|일|주일|주|개월|달)\s*(?:동안|간|안에|내|에\s?걸쳐|걸쳐)/g;

const SLICES_EN = [
  new RegExp(
    String.raw`\b(?:in|into|across|over)\s+(${NUM_W})\s+(?:equal\s+)?(?:parts|pieces|slices|chunks|installments|instalments|steps|tranches|portions|orders|buys|sells|trades|fills)\b`,
    "g",
  ),
  new RegExp(String.raw`\bsplit\s+(?:it\s+)?(?:in)?to\s+(${NUM_W})\b`, "g"),
  new RegExp(
    String.raw`\b(${NUM_W})\s+(?:equal\s+)?(?:parts|pieces|slices|chunks|installments|instalments|tranches|portions)\b`,
    "g",
  ),
];
const SLICES_KO = [
  /(\d+|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*(?:번|회|조각|차례|등분)\s*(?:에|으로)?\s*(?:나눠|나누어|분할|쪼개)/g,
  /분할\s*(\d+)\s*(?:번|회)/g,
  /(\d+)\s*(?:회|번)\s*(?:분할|나눠)/g,
];
const SLICED_WORD =
  /\b(?:dca|drip|stagger(?:ed)?|split|slice[sd]?|in pieces|in parts|in chunks|in installments)\b|분할|나눠|나누어|쪼개|분산|적립식/;

const RECURRING =
  /\b(?:every|each)\s+(?:other\s+|\d+\s+)?(?:second|minute|hour|day|week|month)s?\b|\bper\s+(?:day|hour|week|month)\b|\ba\s+(?:day|week|hour|month)\b|\b(?:daily|hourly|weekly|monthly)\b|매일|매주|매시간|매달|마다|하루에/;

const QUOTE_WORD = String.raw`(?:usdt|usdc|usd|dollars?|bucks?|달러|테더)`;
const QUOTE_AFTER = new RegExp(String.raw`^\s*(usdt|usdc|usd|dollars?|bucks?|달러|테더)`);
const SYMBOL_AFTER = /^\s*([a-z][a-z0-9.]{1,11})(?![a-z0-9])/;

const LOOK = String.raw`\s*(?:about|around|approximately|roughly|~)?\s*\$?\s*$`;
const CEIL_BEFORE = new RegExp(
  String.raw`(?:under|below|beneath|less than|lower than|cheaper than|no higher than|not above|not over|<=?|≤|(?:drops?|falls?|dips?|sinks?|slips?|goes|gets|comes|trades?)(?:\s+down)?\s+(?:to|below|under)|at or (?:under|below)|or (?:under|below))${LOOK}`,
);
const FLOOR_BEFORE = new RegExp(
  String.raw`(?:over|above|beyond|higher than|(?<!no )(?<!not )more than|greater than|exceeds?|no lower than|not below|not under|>=?|≥|(?:rises?|climbs?|goes|gets|pumps?|trades?|reaches?|hits?|jumps?)(?:\s+up)?\s+(?:to|above|over)|reaches|hits|at or (?:over|above)|or (?:over|above))${LOOK}`,
);
const EITHER_BEFORE = new RegExp(String.raw`(?:\bat|@|price of|limit of|limit|priced at|price)${LOOK}`);
const CEIL_AFTER = new RegExp(
  String.raw`^\s*${QUOTE_WORD}?\s*(?:or\s+(?:less|lower|below|under|cheaper)|and\s+(?:below|under|lower)|이하|미만|아래|밑|(?:으로)?\s*(?:떨어지|내려가|하락하|밑돌))`,
);
const FLOOR_AFTER = new RegExp(
  String.raw`^\s*${QUOTE_WORD}?\s*(?:or\s+(?:more|higher|above|over)|and\s+(?:above|over|higher)|이상|초과|위|(?:으로)?\s*(?:오르|올라가|상승하|넘|웃돌))`,
);
const PER_ASSET = new RegExp(
  String.raw`^\s*${QUOTE_WORD}?\s*(?:per|/|each|apiece)\s*(?!(?:trade|order|fill|day|hour|week|month|slice|piece|part|buy|sell|transaction)\b)[a-z]`,
);

const UNIT_STOP = new Set([
  "of",
  "in",
  "at",
  "per",
  "under",
  "below",
  "above",
  "over",
  "when",
  "if",
  "to",
  "and",
  "or",
  "for",
  "on",
  "with",
  "worth",
  "each",
  "a",
  "an",
  "the",
  "from",
  "by",
  "using",
  "into",
  "as",
  "then",
  "up",
  "down",
  "within",
  "until",
  "till",
  "via",
  "once",
  "whenever",
  "it",
  "its",
  "but",
  "so",
  "than",
  "no",
  "not",
  "or",
  "less",
  "more",
  "most",
  "least",
  "max",
  "min",
]);
/** Words that are never the name of an asset. */
const STOP = new Set([
  ...UNIT_STOP,
  "buy",
  "sell",
  "price",
  "drops",
  "drop",
  "falls",
  "fall",
  "dips",
  "dip",
  "goes",
  "go",
  "gets",
  "get",
  "rises",
  "rise",
  "reaches",
  "hits",
  "lower",
  "higher",
  "greater",
  "only",
  "please",
  "pls",
  "can",
  "you",
  "could",
  "would",
  "will",
  "i",
  "want",
  "wanna",
  "like",
  "need",
  "let's",
  "lets",
  "also",
  "now",
  "today",
  "current",
  "market",
  "pool",
  "spot",
  "limit",
  "margin",
  "slippage",
  "worse",
  "better",
  "amount",
  "total",
  "single",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "twelve",
  "twenty",
  "week",
  "weeks",
  "day",
  "days",
  "hour",
  "hours",
  "minute",
  "minutes",
  "month",
  "months",
  "second",
  "seconds",
  "parts",
  "pieces",
  "slices",
  "chunks",
  "dca",
  "split",
  "spread",
  "equal",
  "tranches",
  "orders",
  "trades",
  "fills",
  "token",
  "tokens",
  "coin",
  "coins",
  "some",
  "my",
  "vault",
  "funds",
  "money",
  "percent",
  "next",
  "coming",
  "following",
  "valid",
  "expires",
  "expire",
  "lasting",
  "active",
  "keep",
  "open",
  "stay",
  "usdt",
  "usdc",
  "usd",
  "dollar",
  "dollars",
  "buck",
  "bucks",
  "about",
  "around",
  "roughly",
  "approximately",
  "this",
  "that",
  "these",
  "those",
  "just",
  "really",
  "while",
  "cheap",
  "cheaper",
  "expensive",
  "kindly",
  "me",
  "it's",
  "is",
  "are",
  "be",
  "do",
  "does",
  "did",
  "have",
  "has",
  "was",
  "were",
  "should",
  "shall",
  "may",
  "might",
  "must",
  "tick",
  "ticks",
  "steps",
  "step",
  "portions",
  "installments",
  "instalments",
  "stagger",
  "staggered",
  "drip",
  "all",
  "any",
  "every",
  "each",
  "other",
  "some",
  "same",
  "fee",
  "fees",
  "included",
  "including",
  "include",
  "plus",
  "minus",
]);

const TOKEN = /(?<![a-z0-9.])([a-z][a-z0-9.]{1,11})(?![a-z0-9])/g;
const NUMBER = /(?<![a-z0-9._])(\d+(?:,\d{3})*(?:\.\d+)?)/g;

function secondsOf(n: string, unit: string): number | null {
  const v = readNumber(n);
  const per = UNIT_SECONDS[unit.replace(/s$/, "")];
  if (v === null || per === undefined) return null;
  const s = Math.round(Number(v) * per);
  return Number.isFinite(s) && s > 0 ? s : null;
}

interface Times {
  readonly rest: string;
  readonly plan: number | null;
  readonly valid: number | null;
  readonly koPeriod: number | null;
  readonly slices: number | null;
}

/** The spans of time said, taken out of the text so their numbers are not read as amounts or prices. */
function takeTimes(s: string): Times {
  let rest = s;
  let plan: number | null = null;
  let valid: number | null = null;
  let koPeriod: number | null = null;
  let slices: number | null = null;
  const en = (re: RegExp, set: (v: number) => void) => {
    rest = rest.replace(re, (whole, ...args: unknown[]) => {
      const g = args[args.length - 1] as { u1?: string; n?: string; u2?: string };
      const v = g.u1 !== undefined ? secondsOf("1", g.u1) : secondsOf(g.n ?? "", g.u2 ?? "");
      if (v === null) return whole;
      set(v);
      return " ";
    });
  };
  en(PLAN_EN, (v) => (plan = v));
  en(VALID_EN, (v) => (valid = v));
  rest = rest.replace(KO_WORD, (whole, w: string) => {
    const v = KO_WORD_SECONDS[w.replace(/\s/g, "")];
    if (v === undefined) return whole;
    koPeriod = v;
    return " ";
  });
  rest = rest.replace(KO_NUM, (whole, n: string, u: string) => {
    const per = KO_UNIT_SECONDS[u];
    const v = per === undefined ? null : Math.round(Number(n) * per);
    if (v === null || !(v > 0)) return whole;
    koPeriod = v;
    return " ";
  });
  for (const re of [...SLICES_EN, ...SLICES_KO]) {
    rest = rest.replace(re, (whole, n: string) => {
      const v = readNumber(n);
      if (v === null || v.includes(".")) return whole;
      slices = Number(v);
      return " ";
    });
  }
  return { rest, plan, valid, koPeriod, slices };
}

function margin(s: string, side: Side): { rest: string; found: { percent: string; worse: boolean }[] } {
  const found: { percent: string; worse: boolean }[] = [];
  const rest = s.replace(/(\d+(?:\.\d+)?)\s*(?:%|percent|퍼센트|프로)/g, (whole, n: string, at: number) => {
    const around = `${s.slice(Math.max(0, at - 30), at)} ${s.slice(at + whole.length, at + whole.length + 30)}`;
    const lower = /below|under|lower|less|beneath|cheaper|down|discount|아래|밑|낮|저렴|싸|할인/.test(around);
    const higher = /above|over|higher|more|premium|위|높|비싸|웃/.test(around);
    const dir = lower === higher ? "neutral" : lower ? "lower" : "higher";
    // looser for the owner: a buy that pays more, a sell that takes less; with no direction said, the looser one
    const worse = dir === "neutral" || (side === "buy" ? dir === "higher" : dir === "lower");
    found.push({ percent: n, worse });
    return " ";
  });
  return { rest, found };
}

interface Amount {
  readonly value: string;
  readonly unit: "quote" | "asset" | "none";
  readonly quoteWord: string | null;
  readonly symbol: string | null;
}

function quoteWordOf(raw: string): string {
  if (raw === "$") return "$";
  if (raw.startsWith("dollar") || raw === "달러" || raw.startsWith("buck")) return "dollar";
  if (raw === "테더") return "usdt";
  return raw;
}

function symbolsOf(s: string, fromAmount: string | null): string[] {
  const out: string[] = [];
  const add = (w: string | undefined) => {
    const t = (w ?? "").replace(/\.+$/, "");
    if (t.length >= 2 && !STOP.has(t) && !/^\d/.test(t) && !out.includes(t.toUpperCase())) out.push(t.toUpperCase());
  };
  add(fromAmount ?? undefined);
  add(/\bof\s+([a-z][a-z0-9.]{1,11})/.exec(s)?.[1]);
  add(/\b(?:buy|sell)\s+(?:some\s+)?([a-z][a-z0-9.]{1,11})/.exec(s)?.[1]);
  for (const m of s.matchAll(TOKEN)) add(m[1]);
  return out;
}

/** One message to a rule draft, a refusal in plain words, or `none` when it is not an order to buy or sell. */
export function parseRule(text: string): RuleRead {
  const raw = text.trim();
  if (raw.length === 0 || raw.length > 280 || raw.includes("?")) return NONE;
  const s0 = expandScales(normalise(raw));
  let side: Side | null = null;
  const en = SIDE_EN.exec(s0);
  if (en !== null) side = en[1] === "buy" ? "buy" : "sell";
  else if (!KO_NEGATED.test(s0)) {
    const b = BUY_KO.test(s0);
    const sl = SELL_KO.test(s0);
    if (b && sl)
      return refuse(
        "One rule is either a buy or a sell. Say them as two rules.",
        "규칙 하나는 매수이거나 매도입니다. 둘로 나누어 말해 주세요.",
      );
    side = b ? "buy" : sl ? "sell" : null;
  }
  if (side === null) return NONE;

  const t = takeTimes(s0);
  const m = margin(t.rest, side);
  const rest = m.rest;
  const sliceWord = SLICED_WORD.test(rest) || t.slices !== null;
  // English "over a week" is a plan; Korean "일주일 동안" is a plan only with "분할" or "나눠"
  const plan = t.plan ?? (t.koPeriod !== null && sliceWord ? t.koPeriod : null);
  const valid = t.valid ?? (t.koPeriod !== null && plan === null ? t.koPeriod : null);
  const sliced = plan !== null || sliceWord;

  if (RECURRING.test(rest)) {
    return refuse(
      "A repeating buy (“every day”) is not something a rule does. Give one total over a period instead, for example “buy 70 USDT of WHSK over a week”.",
      "반복 매수(“매일”)는 규칙으로 할 수 없습니다. 기간 동안의 총액으로 말해 주세요. 예: “일주일 동안 70 USDT로 WHSK 분할 매수”.",
    );
  }
  if (m.found.length > 1) {
    return refuse(
      "I read more than one percentage. Give one margin from today's price.",
      "퍼센트가 둘 이상으로 읽힙니다. 오늘 가격 기준 여유는 하나만 말해 주세요.",
    );
  }

  const prices: { value: string; bound: "ceiling" | "floor" | "either" }[] = [];
  const amounts: Amount[] = [];
  for (const n of rest.matchAll(NUMBER)) {
    const index = n.index ?? 0;
    const value = readNumber(n[1] ?? "");
    if (value === null) continue;
    const before = rest.slice(Math.max(0, index - 48), index);
    const after = rest.slice(index + (n[1] ?? "").length, index + (n[1] ?? "").length + 48);
    const bound =
      CEIL_BEFORE.test(before) || CEIL_AFTER.test(after)
        ? "ceiling"
        : FLOOR_BEFORE.test(before) || FLOOR_AFTER.test(after)
          ? "floor"
          : EITHER_BEFORE.test(before) || PER_ASSET.test(after)
            ? "either"
            : null;
    if (bound !== null || PER_ASSET.test(after)) {
      prices.push({ value, bound: bound ?? "either" });
      continue;
    }
    const q = QUOTE_AFTER.exec(after);
    if (q !== null || /\$\s*$/.test(before)) {
      amounts.push({ value, unit: "quote", quoteWord: quoteWordOf(q?.[1] ?? "$"), symbol: null });
      continue;
    }
    const sym = SYMBOL_AFTER.exec(after)?.[1];
    if (sym !== undefined && !UNIT_STOP.has(sym) && !(sym.replace(/s$/, "") in UNIT_SECONDS)) {
      amounts.push({ value, unit: "asset", quoteWord: null, symbol: sym });
      continue;
    }
    amounts.push({ value, unit: "none", quoteWord: null, symbol: null });
  }

  const distinct = <T extends { value: string }>(xs: T[]): T[] =>
    xs.filter((x, i) => xs.findIndex((y) => y.value === x.value) === i);
  const ps = distinct(prices);
  const as = distinct(amounts);
  if (ps.length > 1) {
    return refuse(
      "I read more than one price. Give one price limit.",
      "가격이 둘 이상으로 읽힙니다. 가격 한도는 하나만 말해 주세요.",
    );
  }
  if (as.length > 1) {
    return refuse(
      "I read more than one amount. Give one total, and say how it is spread if you want it in pieces.",
      "수량이 둘 이상으로 읽힙니다. 총량은 하나만 말하고, 나누려면 어떻게 나눌지 말해 주세요.",
    );
  }
  const price = ps[0];
  if (price !== undefined && side === "buy" && price.bound === "floor") {
    return refuse(
      "A buy rule can only cap the price (“under 0.015”): the vault never pays more than your limit. A buy that waits for a higher price is not something it can enforce.",
      "매수 규칙은 가격 상한(“0.015 이하”)만 정할 수 있습니다. 금고는 한도보다 비싸게 사지 않습니다. 더 높은 가격을 기다려 사는 것은 지킬 수 없습니다.",
    );
  }
  if (price !== undefined && side === "sell" && price.bound === "ceiling") {
    return refuse(
      "A sell rule can only set a price floor (“above 70”): the vault never sells for less than your limit. A sell that waits for a lower price is not something it can enforce.",
      "매도 규칙은 가격 하한(“70 이상”)만 정할 수 있습니다. 금고는 한도보다 싸게 팔지 않습니다. 더 낮은 가격을 기다려 파는 것은 지킬 수 없습니다.",
    );
  }
  const mg = m.found[0];
  if (price !== undefined && mg !== undefined) {
    return refuse(
      "Give either a price limit or a margin from today's price, not both.",
      "가격 한도와 오늘 가격 기준 여유 중 하나만 말해 주세요.",
    );
  }
  if (sliced && plan === null) {
    return refuse(
      "Say over how long to spread it, for example “over a week”.",
      "얼마 동안 나눌지 말해 주세요. 예: “일주일 동안”.",
    );
  }
  if (valid !== null && plan !== null && valid < plan) {
    return refuse(
      "The rule would end before the plan does. Make it valid for at least as long as the plan, or leave the end date out.",
      "계획이 끝나기 전에 규칙이 끝납니다. 계획 기간 이상으로 하거나 종료일을 빼 주세요.",
    );
  }
  const a = as[0];
  return {
    kind: "draft",
    draft: {
      side,
      symbols: symbolsOf(rest, a?.symbol ?? null),
      amount: a === undefined ? null : { value: a.value, unit: a.unit, quoteWord: a.quoteWord },
      price: price?.value ?? null,
      margin: mg ?? null,
      planSeconds: plan,
      slices: t.slices,
      sliced,
      validSeconds: valid,
      text: raw,
    },
  };
}

/** Whether a message reads as an order to buy or sell, so the chat answers it with a rule card. */
export function isRuleMessage(text: string): boolean {
  return parseRule(text).kind !== "none";
}
