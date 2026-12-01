/**
 * Prices and ticks, exactly. A pool's price is quote base units per asset base unit (`Price`, a fraction), and a rule's
 * price limit is a pool tick (`MandateVault.Rule.limitTick`). A decimal the owner writes becomes a fraction, a fraction
 * becomes the tick that holds the limit and never goes past it (a buy never pays more, a sell never takes less), and a
 * tick comes back as a number to read. Nothing here uses floating point.
 */
import { priceAtTick, type Price } from "../card";
import { toUnits } from "../controls/proposal";
import type { Side } from "./types";

export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;

/** Which way two prices compare: -1, 0 or 1. */
export function comparePrice(a: Price, b: Price): number {
  const l = a.num * b.den;
  const r = b.num * a.den;
  return l < r ? -1 : l > r ? 1 : 0;
}

/** A price written in whole quote units per whole asset ("0.015") as a fraction of base units, or null if unreadable. */
export function priceFromDecimal(text: string, quoteDecimals: number, assetDecimals: number): Price | null {
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [, frac = ""] = text.split(".");
  const digits = toUnits(text, frac.length);
  if (digits === null || digits === 0n) return null;
  return { num: digits * 10n ** BigInt(quoteDecimals), den: 10n ** BigInt(frac.length) * 10n ** BigInt(assetDecimals) };
}

/** `p` moved by `percent` ("3", "2.5") up or down, exactly; null when a fall would reach zero or the percent is unreadable. */
export function movePrice(p: Price, percent: string, direction: "up" | "down"): Price | null {
  if (!/^\d+(\.\d+)?$/.test(percent)) return null;
  const [, frac = ""] = percent.split(".");
  const pn = toUnits(percent, frac.length);
  if (pn === null) return null;
  const scale = 10n ** BigInt(frac.length);
  const hundred = 100n * scale;
  if (direction === "down" && pn >= hundred) return null;
  const factor = direction === "up" ? hundred + pn : hundred - pn;
  return { num: p.num * factor, den: p.den * hundred };
}

/**
 * The tick that holds `limit`: for a buy the highest price the pool can show that is not above it, for a sell the
 * lowest that is not below it. The asset's price rises with the tick when the asset is token0 and falls when it is
 * token1, so the same limit is a different tick (and a different end of the tick line) for each. Null when no tick
 * in the pool's range holds it.
 */
export function limitTickFor(limit: Price, assetIsToken0: boolean, side: Side): number | null {
  const holds = (t: number): boolean => {
    const c = comparePrice(priceAtTick(t, assetIsToken0), limit);
    return side === "buy" ? c <= 0 : c >= 0;
  };
  // the ticks that hold the limit are a run that starts at one end of the line: find its far edge
  const fromLow = (side === "buy") === assetIsToken0;
  if (fromLow) {
    if (!holds(MIN_TICK)) return null;
    if (holds(MAX_TICK)) return MAX_TICK;
    let lo = MIN_TICK;
    let hi = MAX_TICK;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (holds(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  if (!holds(MAX_TICK)) return null;
  if (holds(MIN_TICK)) return MIN_TICK;
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (holds(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** A whole number of units to its exact decimal, without trailing zeros ("20", "0.05", "28.571429"). */
export function plainUnits(v: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = (v / base).toLocaleString("en-US");
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac.length === 0 ? whole : `${whole}.${frac}`;
}

/** The significant digits a price is shown with. */
const SHOWN_DIGITS = 6;

/**
 * A price as whole quote units per whole asset, to six significant digits, rounded the way the sentence needs: up for
 * "at most", down for "at least", so the figure shown is always a true bound.
 */
export function priceText(
  p: Price,
  quoteDecimals: number,
  assetDecimals: number,
  round: "up" | "down" | "nearest",
): string {
  const num = p.num * 10n ** BigInt(assetDecimals);
  const den = p.den * 10n ** BigInt(quoteDecimals);
  if (num === 0n) return "0";
  // e: the power of ten the price starts at (0.0149 starts at -2)
  let e = num.toString().length - den.toString().length;
  const atLeast = (x: number): boolean => (x >= 0 ? num >= den * 10n ** BigInt(x) : num * 10n ** BigInt(-x) >= den);
  if (!atLeast(e)) e -= 1;
  const k = SHOWN_DIGITS - 1 - e;
  const n = k >= 0 ? num * 10n ** BigInt(k) : num;
  const d = k >= 0 ? den : den * 10n ** BigInt(-k);
  let scaled = n / d;
  const rest = n % d;
  if (rest !== 0n && (round === "up" || (round === "nearest" && rest * 2n >= d))) scaled += 1n;
  const digits = scaled.toString();
  if (k <= 0) return (BigInt(digits) * 10n ** BigInt(-k)).toLocaleString("en-US");
  const padded = digits.padStart(k + 1, "0");
  const whole = BigInt(padded.slice(0, -k)).toLocaleString("en-US");
  const frac = padded.slice(-k).replace(/0+$/, "");
  return frac.length === 0 ? whole : `${whole}.${frac}`;
}
