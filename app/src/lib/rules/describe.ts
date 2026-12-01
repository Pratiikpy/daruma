/**
 * A rule in plain, exact words, English and Korean: the same description on the card the owner signs and in the list of
 * the rules already kept, so what was signed is read back as it was shown. Every figure comes from the rule's own
 * terms (the price limit from its tick), never from what was said.
 */
import { priceAtTick } from "../card";
import type { Bilingual } from "../i18n";
import { plainUnits, priceText } from "./price";
import type { RulePool, RuleTerms } from "./types";

export interface Row {
  readonly key: string;
  readonly label: Bilingual;
  readonly value: Bilingual;
}

export interface Described {
  readonly title: Bilingual;
  readonly words: Bilingual;
  readonly rows: readonly Row[];
}

export interface QuoteInfo {
  readonly symbol: string;
  readonly decimals: number;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** A length of time in its largest whole unit: 604800 is "1 week", 90000 is "25 hours". */
export function durationText(seconds: number): Bilingual {
  const units: readonly [number, string, string, string][] = [
    [604_800, "week", "weeks", "주"],
    [86_400, "day", "days", "일"],
    [3_600, "hour", "hours", "시간"],
    [60, "minute", "minutes", "분"],
  ];
  for (const [per, one, many, ko] of units) {
    if (seconds >= per && seconds % per === 0) {
      const n = seconds / per;
      return bi(`${n} ${n === 1 ? one : many}`, `${n}${ko}`);
    }
  }
  return bi(`${seconds} ${seconds === 1 ? "second" : "seconds"}`, `${seconds}초`);
}

/** A moment in UTC, the same for every reader. */
export function utcText(unix: bigint | number): string {
  const ms = Number(unix) * 1_000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return String(unix);
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The price limit a rule's tick holds, as the sentence states it: up for "at most", down for "at least". */
export function limitText(
  rule: RuleTerms,
  pool: Pick<RulePool, "assetDecimals" | "assetIsToken0">,
  q: QuoteInfo,
): string {
  return priceText(
    priceAtTick(rule.limitTick, pool.assetIsToken0),
    q.decimals,
    pool.assetDecimals,
    rule.buy ? "up" : "down",
  );
}

export function describeRule(
  rule: RuleTerms,
  pool: Pick<RulePool, "symbol" | "assetDecimals" | "assetIsToken0">,
  q: QuoteInfo,
): Described {
  const S = pool.symbol;
  const Q = q.symbol;
  const unitDecimals = rule.buy ? q.decimals : pool.assetDecimals;
  const unit = rule.buy ? Q : S;
  const total = `${plainUnits(rule.total, unitDecimals)} ${unit}`;
  const per = `${plainUnits(rule.maxPerFill, unitDecimals)} ${unit}`;
  const price = limitText(rule, pool, q);
  const pieces = rule.maxPerFill < rule.total;
  const gap = rule.minInterval > 0 ? durationText(rule.minInterval) : null;
  const end = utcText(rule.expiry);

  const title = rule.buy ? bi(`Buy ${S}`, `${S} 매수`) : bi(`Sell ${S}`, `${S} 매도`);
  const limitEn = rule.buy
    ? `at most ${price} ${Q} per ${S}, fees included`
    : `at least ${price} ${Q} per ${S}, fees included`;
  const limitKo = rule.buy ? `${S}당 최대 ${price} ${Q}(수수료 포함)` : `${S}당 최소 ${price} ${Q}(수수료 포함)`;
  const condKo = rule.buy
    ? `가격이 ${S}당 ${price} ${Q} 이하(수수료 포함)일 때만`
    : `가격이 ${S}당 ${price} ${Q} 이상(수수료 포함)일 때만`;
  const split = pieces
    ? bi(
        `, in fills of at most ${per}${gap === null ? "" : `, at least ${gap.en} apart`}`,
        `, 1회 최대 ${per}${gap === null ? "" : `, 체결 간격 최소 ${gap.ko}`}`,
      )
    : bi("", "");
  const words = rule.buy
    ? bi(
        `Buy up to ${total} of ${S}, only while the price is ${limitEn}${split.en}, until ${end}.`,
        `${S} 매수: 최대 ${total}, ${condKo}${split.ko}, ${end}까지.`,
      )
    : bi(
        `Sell up to ${total}, only while the price is ${limitEn}${split.en}, until ${end}.`,
        `${S} 매도: 최대 ${total}, ${condKo}${split.ko}, ${end}까지.`,
      );

  const rows: Row[] = [
    { key: "total", label: bi("Total", "총량"), value: bi(`up to ${total}`, `최대 ${total}`) },
    { key: "limit", label: bi("Price limit", "가격 한도"), value: bi(limitEn, limitKo) },
  ];
  if (pieces)
    rows.push({ key: "each", label: bi("Each fill", "1회 체결"), value: bi(`at most ${per}`, `최대 ${per}`) });
  if (gap !== null)
    rows.push({
      key: "gap",
      label: bi("Between fills", "체결 간격"),
      value: bi(`at least ${gap.en}`, `최소 ${gap.ko}`),
    });
  rows.push({ key: "ends", label: bi("Ends", "종료"), value: bi(end, end) });
  return { title, words, rows };
}
