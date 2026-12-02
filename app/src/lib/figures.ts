/**
 * An amount as a person reads it. Figures stay exact (PRODUCT 10): a token with six decimals or fewer (mainnet USDT)
 * is always shown to the unit, trailing zeros dropped. Only a token with more (testnet's 18-decimal USDT, WHSK) is
 * rounded, because eighteen digits cannot be read and pushed the proof page's card off a phone (QA 2026-12-02): at or
 * above one whole unit to four decimals, below it to six significant digits (so 0.0000708 is not 0.0000), half up.
 * The exact amount is `exact()`, for a title, so nothing is hidden.
 */

const SIG = 6;
const EXACT_UP_TO = 6;
const WHOLE_DECIMALS = 4;

function roundTo(v: bigint, decimals: number, keep: number): bigint {
  // v in base units with `decimals` places; returns v rounded half up to `keep` places, still in base units
  if (keep >= decimals) return v;
  const step = 10n ** BigInt(decimals - keep);
  return ((v + step / 2n) / step) * step;
}

export function exact(v: bigint, decimals: number): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (a % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const body = `${(a / base).toLocaleString("en-US")}${frac.length > 0 ? `.${frac}` : ""}`;
  return neg ? `−${body}` : body;
}

/** `v` (base units with `decimals` places) for reading; see the module note. */
export function readable(v: bigint, decimals: number): string {
  if (decimals <= EXACT_UP_TO) return exact(v, decimals);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  let keep: number;
  if (a >= base || a === 0n) keep = Math.min(WHOLE_DECIMALS, decimals);
  else {
    const digits = a.toString().length; // significant digits of the fraction start here
    const leadingZeros = decimals - digits;
    keep = Math.min(decimals, leadingZeros + SIG);
  }
  const r = roundTo(a, decimals, keep);
  const frac = (r % base).toString().padStart(decimals, "0").slice(0, keep).replace(/0+$/, "");
  const body = `${(r / base).toLocaleString("en-US")}${frac.length > 0 ? `.${frac}` : ""}`;
  return neg ? `−${body}` : body;
}
