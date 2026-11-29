/**
 * The limits form (PRD C6, PRODUCT 4.6): every mandate field as one plain sentence the owner completes, its allowed
 * range (from the vault's own `MandateRules.validate`, the field's on-chain type, and the pools' price history for the
 * average window), and the reading of what the owner typed back into the vault's value. One field, one mandate key.
 *
 * Labels follow `own-pod` StrategyForm ("Stop after losing", "Never hold more than"): a sentence with the number in it,
 * not a variable name.
 */
import { type Field, type Mandate, FIELDS } from "../controls/mandate";
import { toUnits } from "../controls/proposal";
import type { Bilingual, Lang } from "../i18n";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export type Kind = "quote" | "percent" | "count" | "duration" | "date" | "choice";

export interface FormField {
  readonly field: Field;
  /** The sentence, with "…" where the number goes. */
  readonly sentence: Bilingual;
  readonly kind: Kind;
  /** Zero switches the rule off (an exit rule or the heartbeat). */
  readonly zeroIsOff: boolean;
  readonly main: boolean;
}

/** PRODUCT 4.6's sentences first, then the rest under "More rules". */
export const FORM: readonly FormField[] = [
  f("maxTradeQuote", "Never put more than … in one trade", "한 번에 …보다 많이 넣지 않기", "quote", true),
  f(
    "maxAssetBps",
    "Never put more than … of the vault into one asset",
    "한 자산에 금고의 …보다 많이 넣지 않기",
    "percent",
    true,
  ),
  f("minCashBps", "Always keep at least … of the vault in cash", "금고의 … 이상은 항상 현금으로 두기", "percent", true),
  f("maxTradesPerDay", "Trade at most … times a day", "하루에 최대 …번 거래하기", "count", true),
  f("cooldown", "Wait at least … between trades", "거래 사이에 최소 … 기다리기", "duration", true),
  f("dailyLossBps", "Stop for the day after losing …", "하루에 … 잃으면 그날은 멈추기", "percent", true),
  f(
    "stopLossBps",
    "Close a position if it falls … from my cost",
    "매수가보다 … 떨어지면 포지션 닫기",
    "percent",
    true,
    true,
  ),
  f(
    "takeProfitBps",
    "Take profit when a position is … above my cost",
    "매수가보다 … 오르면 이익 실현하기",
    "percent",
    true,
    true,
  ),
  f(
    "maxImpactBps",
    "Refuse a trade that moves the price more than …",
    "가격을 …보다 많이 움직이는 거래 거절하기",
    "percent",
    true,
  ),
  f("closeOnHalt", "When the loss ladder halts trading …", "손실 단계로 거래가 중지되면 …", "choice", true),
  f("expiry", "Run until …", "… 까지 운용하기", "date", true),
  f("dailyNotionalQuote", "Trade at most … in total a day", "하루 총 거래 금액 … 이하", "quote", false),
  f(
    "dailyCostQuote",
    "Spend at most … a day on fees and price impact",
    "수수료와 가격 영향에 하루 … 이하 쓰기",
    "quote",
    false,
  ),
  f(
    "maxSlippageBps",
    "Accept a fill at most … worse than the quote",
    "견적보다 최대 … 나쁜 체결까지 받기",
    "percent",
    false,
  ),
  f(
    "maxSpotTwapBps",
    "Refuse to trade when the price is … off its recent average",
    "가격이 최근 평균에서 … 벗어나면 거래 거절",
    "percent",
    false,
  ),
  f(
    "maxRefDevBps",
    "Refuse to trade when the pool is … off the world price",
    "풀이 외부 가격에서 … 벗어나면 거래 거절",
    "percent",
    false,
  ),
  f(
    "minTradeProbBps",
    "Trade only when the stated chance is at least …",
    "제시된 확률이 … 이상일 때만 거래",
    "percent",
    false,
  ),
  f(
    "trailingBps",
    "Close a position that falls … from its best price",
    "최고가에서 … 떨어진 포지션 닫기",
    "percent",
    false,
    true,
  ),
  f("maxHolding", "Close a position held longer than …", "… 넘게 보유한 포지션 닫기", "duration", false, true),
  f(
    "exitSlipBps",
    "Let a closing trade take at most … worse than the average price",
    "청산 거래는 평균 가격보다 최대 … 나쁘게까지 허용",
    "percent",
    false,
  ),
  f("twapWindow", "Average the price over …", "가격을 … 동안 평균 내기", "duration", false),
  f(
    "heartbeatTimeout",
    "Let anyone close my positions if the agent is silent for …",
    "에이전트가 … 동안 응답이 없으면 누구나 포지션을 닫을 수 있게 하기",
    "duration",
    false,
    true,
  ),
];

function f(field: Field, en: string, ko: string, kind: Kind, main: boolean, zeroIsOff = false): FormField {
  return { field, sentence: bi(en, ko), kind, zeroIsOff, main };
}

export interface Range {
  readonly min: bigint;
  readonly max: bigint;
  readonly text: Bilingual;
}

const U16 = 65_535n;
const U32 = 4_294_967_295n;
const U128 = 2n ** 128n - 1n;

export interface RangeContext {
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  /** The longest average window every listed pool's history covers. */
  readonly maxTwapWindow: number;
  readonly now: number;
}

const pct = (bps: bigint): string => {
  const whole = bps / 100n;
  const frac = (bps % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}%` : `${whole}%`;
};

/** The values the vault takes for a field, from `MandateRules.validate` and the field's type in `Mandate`. */
export function rangeOf(field: Field, c: RangeContext): Range {
  const r = (min: bigint, max: bigint, en: string, ko: string): Range => ({ min, max, text: bi(en, ko) });
  switch (field) {
    case "maxAssetBps":
    case "minCashBps":
    case "minTradeProbBps":
      return r(0n, 10_000n, "0% to 100%", "0%에서 100%");
    case "maxSlippageBps":
    case "maxRefDevBps":
    case "dailyLossBps":
      return r(0n, 9_999n, "0% to 99.99%", "0%에서 99.99%");
    case "stopLossBps":
    case "trailingBps":
      return r(0n, 9_999n, "0 (off) to 99.99%", "0(꺼짐)에서 99.99%");
    case "takeProfitBps":
      return r(0n, U16, `0 (off) to ${pct(U16)}`, `0(꺼짐)에서 ${pct(U16)}`);
    case "maxImpactBps":
    case "maxSpotTwapBps":
      return r(1n, U16, `0.01% to ${pct(U16)}`, `0.01%에서 ${pct(U16)}`);
    case "exitSlipBps":
      return r(1n, 500n, "0.01% to 5%", "0.01%에서 5%");
    case "twapWindow": {
      const max = BigInt(Math.min(1_800, c.maxTwapWindow));
      const capped = max < 1_800n;
      return r(
        300n,
        max,
        `5 min to ${Number(max) / 60} min${capped ? " (what the pools' price history covers)" : ""}`,
        `5분에서 ${Number(max) / 60}분${capped ? "(풀의 가격 기록이 허용하는 만큼)" : ""}`,
      );
    }
    case "maxTradesPerDay":
      return r(0n, U16, "0 to 65,535", "0에서 65,535");
    case "cooldown":
      return r(0n, U32, "none to 49,710 days", "없음에서 49,710일");
    case "maxHolding":
    case "heartbeatTimeout":
      return r(0n, U32, "0 (off) to 49,710 days", "0(꺼짐)에서 49,710일");
    case "maxTradeQuote":
    case "dailyNotionalQuote":
    case "dailyCostQuote":
      return r(0n, U128, `0 ${c.quoteSymbol} or more`, `0 ${c.quoteSymbol} 이상`);
    case "expiry":
      return r(BigInt(c.now) + 1n, 2n ** 64n - 1n, "a date after today", "오늘 이후 날짜");
    case "closeOnHalt":
      return r(0n, 1n, "close or keep", "닫기 또는 유지");
  }
}

export type Reading =
  | { readonly ok: true; readonly value: Mandate[Field] }
  | { readonly ok: false; readonly why: Bilingual };

const DURATION: Readonly<Record<string, number>> = { s: 1, min: 60, h: 3_600, d: 86_400 };

/**
 * What the owner typed, back to the vault's value, or why it does not read. `unit` is the duration unit chosen beside a
 * duration field ("min", "h", "d"); a date is `YYYY-MM-DD` and means the end of that day, UTC.
 */
export function readField(field: Field, text: string, c: RangeContext, unit = "min"): Reading {
  const spec = FORM.find((x) => x.field === field);
  if (spec === undefined) return no("Not a field of the limits.", "한도 항목이 아닙니다.");
  const t = text.trim().replace(/,/g, "");
  const range = rangeOf(field, c);
  if (spec.kind === "choice") {
    if (t === "close") return { ok: true, value: true };
    if (t === "keep") return { ok: true, value: false };
    return no("Choose close or keep.", "닫기나 유지를 고르세요.");
  }
  if (spec.kind === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
    if (m === null) return no("Write the date as YYYY-MM-DD.", "날짜를 YYYY-MM-DD로 쓰세요.");
    const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== t)
      return no("That date does not exist.", "없는 날짜입니다.");
    const end = BigInt(day / 1_000 + 86_399);
    return within(end, range);
  }
  if (t.length === 0) {
    return spec.zeroIsOff ? { ok: true, value: zeroOf(field) } : no("Write a number.", "숫자를 쓰세요.");
  }
  if (!/^\d+(\.\d+)?$/.test(t)) return no("Write a number, like 25 or 2.5.", "25나 2.5처럼 숫자를 쓰세요.");
  let raw: bigint | null;
  switch (spec.kind) {
    case "quote":
      raw = toUnits(t, c.quoteDecimals);
      if (raw === null)
        return no(
          `At most ${c.quoteDecimals} decimal places for ${c.quoteSymbol}.`,
          `${c.quoteSymbol}는 소수점 ${c.quoteDecimals}자리까지입니다.`,
        );
      break;
    case "percent":
      raw = toUnits(t, 2);
      if (raw === null) return no("At most two decimal places, like 2.25%.", "2.25%처럼 소수점 두 자리까지입니다.");
      break;
    case "count":
      if (t.includes(".")) return no("A whole number.", "정수로 쓰세요.");
      raw = BigInt(t);
      break;
    case "duration": {
      const per = DURATION[unit];
      if (per === undefined) return no("Choose minutes, hours or days.", "분, 시간, 일 중에서 고르세요.");
      const scaled = toUnits(t, 4);
      if (scaled === null) return no("At most four decimal places.", "소수점 네 자리까지입니다.");
      const seconds = scaled * BigInt(per);
      if (seconds % 10_000n !== 0n) return no("That is not a whole number of seconds.", "정수 초가 아닙니다.");
      raw = seconds / 10_000n;
      break;
    }
    default:
      return no("Not a field of the limits.", "한도 항목이 아닙니다.");
  }
  return within(raw, range, field);
}

function within(v: bigint, range: Range, field?: Field): Reading {
  if (v < range.min || v > range.max) {
    return no(`Outside what the vault takes: ${range.text.en}.`, `금고가 받는 범위 밖입니다: ${range.text.ko}.`);
  }
  if (field === undefined) return { ok: true, value: v };
  const big = new Set<Field>(["expiry", "maxTradeQuote", "dailyNotionalQuote", "dailyCostQuote"]);
  return { ok: true, value: big.has(field) ? v : Number(v) };
}

function zeroOf(field: Field): Mandate[Field] {
  return field === "expiry" ? 0n : 0;
}

function no(en: string, ko: string): Reading {
  return { ok: false, why: bi(en, ko) };
}

/** A field's value as the form shows it: the text the owner would type, and the duration unit beside it. */
export function formValue(field: Field, m: Mandate, c: RangeContext): { readonly text: string; readonly unit: string } {
  const spec = FORM.find((x) => x.field === field);
  const v = m[field];
  if (spec === undefined) return { text: String(v), unit: "" };
  switch (spec.kind) {
    case "choice":
      return { text: v ? "close" : "keep", unit: "" };
    case "date":
      return { text: new Date(Number(v) * 1_000).toISOString().slice(0, 10), unit: "" };
    case "quote":
      return { text: decimal(BigInt(v as bigint), c.quoteDecimals), unit: c.quoteSymbol };
    case "percent":
      return { text: decimal(BigInt(v as number), 2), unit: "%" };
    case "count":
      return { text: String(v), unit: "" };
    case "duration": {
      const s = Number(v);
      if (s !== 0 && s % 86_400 === 0) return { text: String(s / 86_400), unit: "d" };
      if (s !== 0 && s % 3_600 === 0) return { text: String(s / 3_600), unit: "h" };
      if (s % 60 === 0) return { text: String(s / 60), unit: "min" };
      return { text: String(s), unit: "s" };
    }
  }
}

function decimal(v: bigint, places: number): string {
  const unit = 10n ** BigInt(places);
  const whole = v / unit;
  const frac = (v % unit).toString().padStart(places, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

/** Every field the form reads, in the vault's order: a check that the form covers the whole mandate. */
export const COVERED: readonly Field[] = FIELDS.filter((x) => FORM.some((y) => y.field === x));

/** The words for the duration units, for the unit picker. */
export const DURATION_UNITS: readonly { readonly unit: string; readonly name: Bilingual }[] = [
  { unit: "s", name: bi("seconds", "초") },
  { unit: "min", name: bi("minutes", "분") },
  { unit: "h", name: bi("hours", "시간") },
  { unit: "d", name: bi("days", "일") },
];

export function sentenceParts(s: FormField, lang: Lang): readonly [string, string] {
  const [a, b] = s.sentence[lang].split("…");
  return [a ?? "", b ?? ""];
}

export interface Entry {
  readonly text: string;
  readonly unit: string;
}

export interface FormResult {
  /** Only the fields the owner changed: an untouched field keeps the vault's value exactly. */
  readonly patch: Partial<Mandate>;
  readonly errors: Partial<Record<Field, Bilingual>>;
}

/**
 * The form's entries to a change of the mandate. A field whose entry is still what the form showed is left out, so the
 * value the vault holds is kept to the second and the unit (an expiry inside a day, a cooldown in seconds) even when
 * the form shows it rounded.
 */
export function patchFromForm(entries: Partial<Record<Field, Entry>>, m: Mandate, c: RangeContext): FormResult {
  const patch: Record<string, unknown> = {};
  const errors: Partial<Record<Field, Bilingual>> = {};
  for (const x of FORM) {
    const e = entries[x.field];
    if (e === undefined) continue;
    const shown = formValue(x.field, m, c);
    if (e.text.trim() === shown.text && e.unit === shown.unit) continue;
    const r = readField(x.field, e.text, c, e.unit);
    if (!r.ok) errors[x.field] = r.why;
    else if (r.value !== m[x.field]) patch[x.field] = r.value;
  }
  return { patch: patch as Partial<Mandate>, errors };
}

/** The widest value each field's on-chain type holds (`MANDATE_TYPES`), so a request cannot overflow an encoding. */
const TYPE_MAX: Readonly<Record<Field, bigint>> = {
  expiry: 2n ** 64n - 1n,
  maxTradeQuote: U128,
  dailyNotionalQuote: U128,
  dailyCostQuote: U128,
  maxTradesPerDay: U16,
  cooldown: U32,
  maxAssetBps: U16,
  minCashBps: U16,
  maxSlippageBps: U16,
  maxSpotTwapBps: U16,
  maxRefDevBps: U16,
  maxImpactBps: U16,
  dailyLossBps: U16,
  minTradeProbBps: U16,
  stopLossBps: U16,
  trailingBps: U16,
  maxHolding: U32,
  takeProfitBps: U16,
  exitSlipBps: U16,
  twapWindow: U32,
  heartbeatTimeout: U32,
  closeOnHalt: 1n,
};

const BIG_FIELDS = new Set<Field>(["expiry", "maxTradeQuote", "dailyNotionalQuote", "dailyCostQuote"]);

/**
 * A change sent by the form, as the server receives it: a JSON object of mandate fields to vault values written as
 * decimal strings ("true"/"false" for the one yes-or-no field). Anything else is refused with the reason; the
 * vault's own rules are checked after, when the change is proposed.
 */
export function readSetParam(raw: string): { ok: true; patch: Partial<Mandate> } | { ok: false; why: string } {
  if (raw.length > 4_096) return { ok: false, why: "set is too long" };
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { ok: false, why: "set is not JSON" };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { ok: false, why: "set is not an object" };
  const patch: Record<string, unknown> = {};
  const entries = Object.entries(obj as Record<string, unknown>);
  if (entries.length === 0) return { ok: false, why: "set is empty" };
  for (const [k, v] of entries) {
    if (!(FIELDS as readonly string[]).includes(k)) return { ok: false, why: `${k} is not a mandate field` };
    const field = k as Field;
    if (typeof v !== "string") return { ok: false, why: `${k} must be a string` };
    if (field === "closeOnHalt") {
      if (v !== "true" && v !== "false") return { ok: false, why: "closeOnHalt must be true or false" };
      patch[field] = v === "true";
      continue;
    }
    if (!/^\d{1,40}$/.test(v)) return { ok: false, why: `${k} must be a whole number` };
    const n = BigInt(v);
    if (n > TYPE_MAX[field]) return { ok: false, why: `${k} is larger than its type` };
    patch[field] = BIG_FIELDS.has(field) ? n : Number(n);
  }
  return { ok: true, patch: patch as Partial<Mandate> };
}

/** The form's change as the server takes it (`readSetParam`). */
export function writeSetParam(patch: Partial<Mandate>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, String(v)])));
}
