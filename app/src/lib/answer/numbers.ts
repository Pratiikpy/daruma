/**
 * The number checker (PRD C4): every figure written in a reply must come from a value the turn's tools produced.
 *
 * Adapted from two of our own checkers. From Governor (`repos/binance-governor/src/policy/narration.ts`, MIT): the
 * extraction regex, the scrub of identifiers that look numeric (dates, times, hashes, addresses, block heights), and
 * its grounding rule, precision as written: a figure is grounded when a known value rounds to it at the precision the
 * author wrote it at, so "80,128" grounds 80,127.99 and "80,500" never does. From ARGUS (`truth/grounding.py`): the
 * three-state support (full, partial, none), with a near miss reported and never accepted, and never across a sign;
 * and units, so a figure written as a percentage is grounded only by a percentage (a limit kept in basis points enters
 * as its percentage) and 15 USDT never grounds "15%". Added here: Korean (만 and 억, 퍼센트).
 *
 * A direction is written as a glyph and a word beside an unsigned amount ("▼ 0.78 USDT down"), so the builders add
 * both a signed value and its size; a minus sign written in the text is read as a sign.
 */

export type Unit = "quote" | "percent" | "count" | "price" | "asset" | "seconds" | "plain";

/** One value a tool produced this turn, in the unit a reader would write it in. */
export interface Known {
  readonly value: number;
  readonly unit: Unit;
}

export interface Written {
  readonly value: number;
  /** The text as it appears. */
  readonly quote: string;
  /** The rounding step implied by how the figure was written: 1 for "80,128", 0.01 for "80,127.99". */
  readonly step: number;
  readonly percent: boolean;
}

export type Support = "full" | "partial" | "none";

export interface Checked {
  readonly written: Written;
  readonly support: Support;
  /** For a partial: the known value it nearly is. */
  readonly nearest?: number;
}

/**
 * Spans that look numeric but carry no magnitude, removed before extraction: Governor's list, with an EVM address, a
 * transaction hash, a block or chain reference, a record entry and a mandate version added.
 */
const NON_QUANTITY: readonly RegExp[] = [
  /0x[0-9a-fA-F]{4,}(…[0-9a-fA-F]*)?/g, // addresses, hashes, and their shortened forms (0x5876…58fa)
  /\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?( UTC)?/g, // timestamps
  /\d{4}-\d{2}-\d{2}/g, // dates
  /\b\d{1,2}:\d{2}(:\d{2})?\b/g, // clock times
  /\b(block|블록)\s?#?[\d,]+/gi, // "block 36,370,441"
  /\b(chain|체인)\s?\d+/gi, // chain ids
  /\b(entry|record)\s?#?\d+|#\d+/gi, // record entries
  /\bversion\s?\d+|버전\s?\d+/gi, // mandate versions
  /\bgates?\s?\d{1,2}\b|\d{1,2}번 관문/gi, // the kernel's gates by number: "gate 8", "8번 관문"
  /\b[0-9a-f]{12,}\b/gi, // bare hashes
];

const SCALE: Readonly<Record<string, number>> = { k: 1e3, m: 1e6, bn: 1e9, b: 1e9, 만: 1e4, 억: 1e8 };

export function extract(text: string): Written[] {
  let s = text;
  for (const re of NON_QUANTITY) s = s.replace(re, " ");
  const out: Written[] = [];
  const re = /(-|−)?\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s?(bn|[kmb](?![a-z])|만|억)?\s?(%|퍼센트)?/gi;
  for (const m of s.matchAll(re)) {
    const [quote, sign, intPart, frac, suffix, pct] = m;
    if (intPart === undefined) continue;
    let value = Number(`${intPart.replace(/,/g, "")}${frac ?? ""}`);
    if (!Number.isFinite(value)) continue;
    const scale = suffix ? (SCALE[suffix.toLowerCase()] ?? 1) : 1;
    value *= scale;
    if (sign) value = -value;
    const decimals = frac ? frac.length - 1 : 0;
    out.push({ value, quote: quote.trim(), step: 10 ** -decimals * scale, percent: pct !== undefined });
  }
  return out;
}

function within(w: Written, v: number): boolean {
  return Math.abs(w.value - v) <= w.step / 2 + Math.abs(v) * Number.EPSILON * 8;
}

/** Does this written figure stand for this known value, in a unit it may be written in? */
function matches(w: Written, k: Known): boolean {
  if (w.percent !== (k.unit === "percent")) return false;
  return within(w, k.value);
}

/** ARGUS's partial band: within 10% of a value in the same unit and of the same sign. Reported, never accepted. */
const PARTIAL = 0.1;

export function check(text: string, known: readonly Known[]): Checked[] {
  return extract(text).map((w) => {
    if (known.some((k) => matches(w, k))) return { written: w, support: "full" as const };
    let nearest: number | undefined;
    for (const k of known) {
      if (w.percent !== (k.unit === "percent") || k.value === 0 || Math.sign(k.value) !== Math.sign(w.value)) continue;
      if (Math.abs(w.value - k.value) / Math.abs(k.value) <= PARTIAL) {
        if (nearest === undefined || Math.abs(w.value - k.value) < Math.abs(w.value - nearest)) nearest = k.value;
      }
    }
    return nearest === undefined
      ? { written: w, support: "none" as const }
      : { written: w, support: "partial" as const, nearest };
  });
}

/** The reply's overall support: full only when every figure is. */
export function supportOf(checked: readonly Checked[]): Support {
  if (checked.every((c) => c.support === "full")) return "full";
  return checked.some((c) => c.support !== "none") ? "partial" : "none";
}

/**
 * The translation figure lock (ARGUS `lui/translate.py` `figures_match`): a translated line keeps the source's text
 * unless it carries exactly the same figures, counted with their multiplicity.
 */
export function sameFigures(source: string, translated: string): boolean {
  const key = (t: string) =>
    extract(t)
      .map((w) => `${w.value}${w.percent ? "%" : ""}`)
      .sort()
      .join("|");
  return key(source) === key(translated);
}
