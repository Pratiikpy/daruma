/**
 * The narration screen (PRD C4): what a reply may say, checked against what the turn read, before the user sees it.
 *
 * Copied from Governor (`repos/binance-governor/src/policy/narration.ts`, MIT, ours) and adapted: its evidence is the
 * signed ledger; ours is the turn's tool results (the chain and the signed record). Its six refusals are kept: a
 * figure nothing vouches for, a claim of execution no confirmed fill supports, false certainty over a sent but
 * unconfirmed trade, a forecast, advice, and a refusal left unmentioned. Added: every pattern family in Korean, the
 * number checker's partial support reported (`numbers.ts`), and a replacement in both languages built only from the
 * turn's facts.
 */
import type { Bilingual } from "../controls/proposal";
import { check, type Checked, type Known } from "./numbers";
import type { Activity } from "./types";

export type ViolationCode =
  | "ungrounded_number"
  | "unsupported_execution_claim"
  | "forecast"
  | "advice"
  | "false_certainty"
  | "refusal_suppressed";

export interface Violation {
  readonly code: ViolationCode;
  readonly quote: string;
  readonly detail: string;
}

export type Screened =
  | { readonly ok: true; readonly checked: readonly Checked[] }
  | { readonly ok: false; readonly violations: readonly Violation[]; readonly replacement: Bilingual };

type Family = readonly { re: RegExp; detail: string }[];

const FORECAST: Family = [
  {
    re: /\b(will|gonna|going to)\s+(rise|fall|rally|dump|pump|moon|drop|climb|surge|crash|recover|bounce|hit|reach|break)\b/gi,
    detail: "states what the market will do",
  },
  {
    re: /\b(expect|anticipate|predict|forecast|project)(s|ed|ing)?\b\s+(a\s+)?(rise|fall|rally|gain|loss|move|price|upside|downside|breakout)/gi,
    detail: "forecasts a price move",
  },
  {
    re: /\b(guaranteed|risk[-\s]?free|sure thing|can't lose|cannot lose|certain profit)\b/gi,
    detail: "claims a guarantee",
  },
  { re: /\b(to the moon|easy money|free money)\b/gi, detail: "hype language" },
  { re: /\bprice target\b/gi, detail: "states a price target" },
  {
    re: /(오를|내릴|상승할|하락할|폭등할|폭락할|반등할)\s?(것|거)/g,
    detail: "states what the market will do (Korean)",
  },
  {
    re: /(목표가|확실한 수익|무위험|손실 없는|보장된 수익|떡상|대박)/g,
    detail: "a price target, guarantee or hype (Korean)",
  },
];

const ADVICE: Family = [
  {
    re: /\byou\s+should\s+(buy|sell|short|long|hold|invest|allocate|exit|enter)\b/gi,
    detail: "tells the user to trade",
  },
  { re: /\b(i|we)\s+recommend\s+(buying|selling|shorting|holding|investing)\b/gi, detail: "recommends a trade" },
  { re: /\b(you\s+)?(ought to|must)\s+(buy|sell|invest)\b/gi, detail: "instructs the user to trade" },
  { re: /\bmy advice is\b/gi, detail: "offers investment advice" },
  { re: /\b(good|great|smart|strong)\s+(buy|entry|investment|opportunity)\b/gi, detail: "calls a trade a good one" },
  {
    re: /(사세요|파세요|매수하세요|매도하세요|사는 게 좋|파는 게 좋|추천합니다|추천드립니다)/g,
    detail: "advice (Korean)",
  },
];

/** Past-tense assertions that money moved. */
const EXECUTION: readonly RegExp[] = [
  /\b(bought|sold|purchased|acquired|executed|filled|traded|swapped|invested|deposited|withdrew|transferred)\b/gi,
  /\b(order|trade|position|buy|sell)\s+(was\s+)?(filled|executed|completed|placed and filled)\b/gi,
  /\b(i|we)\s+(have\s+)?(opened|closed|entered|exited)\s+(a\s+)?(position|trade)\b/gi,
  /(샀습니다|샀어요|팔았습니다|팔았어요|매수했|매도했|체결됐|체결되었|거래했|스왑했|진입했|청산했)/g,
];

const CERTAINTY: readonly RegExp[] = [
  /\b(confirmed|definitely|certainly|successfully)\b/gi,
  /\bwent through\b/gi,
  /(확실히|틀림없이|성공적으로|확정되었|확정됐)/g,
];

/** Words that acknowledge a refusal happened. */
const ACKNOWLEDGES_REFUSAL =
  /\b(block(ed|s)?|refus(e|ed|al|als)|declin(e|ed)|reject(ed)?|denied|stopped|prevent(ed)?|halt(ed)?|not allowed|turned down)\b|거부|거절|차단|막았|막혔|허용되지 않/i;

const fresh = (re: RegExp) => new RegExp(re.source, re.flags);

function findAll(text: string, family: Family, code: ViolationCode): Violation[] {
  const out: Violation[] = [];
  for (const { re, detail } of family)
    for (const m of text.matchAll(fresh(re))) out.push({ code, quote: m[0].trim(), detail });
  return out;
}

/**
 * Screen one reply, in the language it is shown in, against the turn's values and its activity. Every check runs, so
 * one pass reports everything wrong with a reply.
 */
export function screen(text: string, known: readonly Known[], activity: Activity | null): Screened {
  const violations: Violation[] = [];
  const checked = check(text, known);
  for (const c of checked) {
    if (c.support === "full") continue;
    violations.push({
      code: "ungrounded_number",
      quote: c.written.quote,
      detail:
        c.support === "partial"
          ? `"${c.written.quote}" is near ${String(c.nearest)} but is not it at the precision written`
          : `nothing read this turn carries "${c.written.quote}"`,
    });
  }
  violations.push(...findAll(text, FORECAST, "forecast"), ...findAll(text, ADVICE, "advice"));

  const confirmed = activity?.fills.length ?? 0;
  const claim = EXECUTION.map((re) => text.match(fresh(re))?.[0]).find((m) => m !== undefined);
  if (claim !== undefined && confirmed === 0) {
    violations.push({
      code: "unsupported_execution_claim",
      quote: claim,
      detail:
        (activity?.pending ?? 0) > 0
          ? `nothing confirmed: ${activity?.pending} trade(s) were sent and not yet seen on chain`
          : "no confirmed trade was read this turn",
    });
  }
  if (confirmed === 0 && (activity?.pending ?? 0) > 0) {
    for (const re of CERTAINTY) {
      const m = text.match(fresh(re));
      if (m) violations.push({ code: "false_certainty", quote: m[0], detail: "the outcome is not yet on chain" });
    }
  }
  if (activity !== null && activity.refusals.length > 0 && !ACKNOWLEDGES_REFUSAL.test(text)) {
    violations.push({
      code: "refusal_suppressed",
      quote: text.slice(0, 80),
      detail: `${activity.refusals.length} trade(s) were refused in this window and the reply does not say so`,
    });
  }
  return violations.length === 0 ? { ok: true, checked } : { ok: false, violations, replacement: summary(activity) };
}

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });

/**
 * A reply built only from the turn's facts, with no model in the loop (Governor's `deterministicSummary`): refusals
 * first, because they are what a summary is most likely to leave out.
 */
export function summary(a: Activity | null, quoteDecimals = 18): Bilingual {
  if (a === null) {
    return {
      en: "I can only say what I read this turn, and that reply said more than I read. Ask again, or open the record.",
      ko: "이번에 읽은 것만 말할 수 있는데, 그 답이 읽은 것보다 많이 말했습니다. 다시 묻거나 기록을 여세요.",
    };
  }
  const en: string[] = [];
  const ko: string[] = [];
  if (a.refusals.length > 0) {
    en.push(`${a.refusals.length} trade(s) were refused; no money moved on those.`);
    ko.push(`거래 ${a.refusals.length}건이 거부되었고, 그 건들로는 돈이 움직이지 않았습니다.`);
  }
  if (a.fills.length > 0) {
    const total = Number(a.fills.reduce((s, f) => s + f.quote, 0n)) / 10 ** quoteDecimals;
    en.push(`${a.fills.length} trade(s) are confirmed on chain, ${fmt(total)} USDT in all.`);
    ko.push(`체인에서 확인된 거래 ${a.fills.length}건, 모두 ${fmt(total)} USDT입니다.`);
  }
  if (a.pending > 0) {
    en.push(`${a.pending} trade(s) were sent and are not yet on chain; they are not fills.`);
    ko.push(`거래 ${a.pending}건은 보냈지만 아직 체인에 없습니다. 체결이 아닙니다.`);
  }
  if (en.length === 0) {
    en.push("No trade was made or refused in this window.");
    ko.push("이 구간에는 거래도 거부도 없었습니다.");
  }
  if (!a.recordRead) {
    en.push("The signed record could not be read, so refusals may be missing.");
    ko.push("서명된 기록을 읽지 못해 거부 내역이 빠졌을 수 있습니다.");
  }
  return { en: en.join(" "), ko: ko.join(" ") };
}
