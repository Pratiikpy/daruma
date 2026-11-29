/**
 * Three starting sets of limits (PRODUCT 4.6, PRD C6), computed from the vault and the pool it trades rather than
 * written as fixed amounts, because this venue is small: what is a sensible trade on HSKSwap depends on how deep the
 * pool is today. Every number carries the reason it is that number, and the screen shows each one with its basis.
 *
 * The largest trade is the smaller of (a) a share of the vault's value now and (b) the amount of the quote token that
 * would move the pool's price by the preset's impact ceiling at its current in-range depth. (b) holds within the
 * current tick range only; past it the depth can differ, which is why the vault also checks impact itself on every
 * trade (`maxImpactBps`) and refuses a trade that would move the price more.
 */
import type { Mandate } from "../controls/mandate";
import type { Bilingual } from "../i18n";

export type PresetName = "careful" | "balanced" | "bold";

/** The fixed part of a preset, with the reason for each number. */
interface Shape {
  readonly name: Bilingual;
  readonly blurb: Bilingual;
  /** Share of the vault's value per trade, in basis points. */
  readonly tradeShareBps: number;
  /** The most one trade may move the pool's price, in basis points (also the vault's `maxImpactBps`). */
  readonly impactBps: number;
  readonly fixed: Omit<
    Mandate,
    "version" | "expiry" | "maxTradeQuote" | "dailyNotionalQuote" | "dailyCostQuote" | "maxImpactBps"
  >;
}

const DAY = 86_400;
const HOUR = 3_600;

export const SHAPES: Readonly<Record<PresetName, Shape>> = {
  careful: {
    name: { en: "Careful", ko: "신중" },
    blurb: { en: "Small trades, few of them, stops early.", ko: "작게, 드물게 거래하고 일찍 멈춥니다." },
    tradeShareBps: 500, // 5% of the vault a trade: twenty trades before it is all invested
    impactBps: 10, // 0.10%: a third of the 0.30% mainnet pool fee, so the price cost stays below the fee
    fixed: {
      maxTradesPerDay: 3, // the main mainnet pool trades about $1,900 a day (HSK_FACTS); a few trades keep us a small part of it
      cooldown: 2 * HOUR,
      maxAssetBps: 2_500, // at most a quarter in one asset
      minCashBps: 5_000, // half kept in the quote token
      maxSlippageBps: 30, // three times the impact ceiling: room for the fee-free price drift between quote and fill
      maxSpotTwapBps: 50, // refuse when the price sits 0.5% off its recent average: a sign it is being pushed
      maxRefDevBps: 100, // refuse when the pool is 1% off the world price
      dailyLossBps: 100, // stop for the day after losing 1%
      minTradeProbBps: 6_000, // trade only when the stated chance is at least 60%
      stopLossBps: 300,
      trailingBps: 0, // off: on a thin pool a trailing stop is triggered by noise
      maxHolding: 3 * DAY,
      takeProfitBps: 0, // off: gains are not capped
      exitSlipBps: 100, // 1%: an exit should get out even when the pool is moving
      twapWindow: 1_800, // the longest average the vault allows: hardest to push
      heartbeatTimeout: 2 * HOUR,
      closeOnHalt: true,
    },
  },
  balanced: {
    name: { en: "Balanced", ko: "균형" },
    blurb: { en: "Moderate size and pace.", ko: "중간 크기와 속도." },
    tradeShareBps: 1_000,
    impactBps: 25,
    fixed: {
      maxTradesPerDay: 6,
      cooldown: HOUR,
      maxAssetBps: 5_000,
      minCashBps: 3_000,
      maxSlippageBps: 50,
      maxSpotTwapBps: 100,
      maxRefDevBps: 150,
      dailyLossBps: 250,
      minTradeProbBps: 5_500,
      stopLossBps: 500,
      trailingBps: 0,
      maxHolding: 7 * DAY,
      takeProfitBps: 0,
      exitSlipBps: 150,
      twapWindow: 900,
      heartbeatTimeout: 2 * HOUR,
      closeOnHalt: true,
    },
  },
  bold: {
    name: { en: "Bold", ko: "과감" },
    blurb: { en: "Larger trades, more often, wider stops.", ko: "더 크게, 더 자주, 넓은 손절." },
    tradeShareBps: 2_000,
    impactBps: 50,
    fixed: {
      maxTradesPerDay: 10,
      cooldown: 30 * 60,
      maxAssetBps: 7_500,
      minCashBps: 1_000,
      maxSlippageBps: 100,
      maxSpotTwapBps: 200,
      maxRefDevBps: 300,
      dailyLossBps: 500,
      minTradeProbBps: 5_200,
      stopLossBps: 800,
      trailingBps: 0,
      maxHolding: 14 * DAY,
      takeProfitBps: 0,
      exitSlipBps: 250,
      twapWindow: 600,
      heartbeatTimeout: 2 * HOUR,
      closeOnHalt: false, // keeps positions through a halted day instead of selling into it
    },
  },
};

export const PRESETS: readonly PresetName[] = ["careful", "balanced", "bold"];

/** The pool the vault trades most, as read at one block. */
export interface PoolDepth {
  readonly symbol: string;
  readonly sqrtPriceX96: bigint;
  /** In-range liquidity, `liquidity()`. */
  readonly liquidity: bigint;
  /** The pool's fee in hundredths of a basis point (500 = 0.05%). */
  readonly fee: number;
  readonly quoteIsToken0: boolean;
}

export interface PresetInput {
  /** The vault's value now, in quote units; null when it cannot be valued just now. */
  readonly equity: bigint | null;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly pool: PoolDepth | null;
  /** The longest TWAP window every listed pool's history covers (cardinality × 2 s), capped at the vault's 1,800 s. */
  readonly maxTwapWindow: number;
  readonly now: number;
}

export type Basis =
  | { readonly kind: "share"; readonly bps: number; readonly of: bigint }
  | { readonly kind: "depth"; readonly bps: number; readonly symbol: string }
  | { readonly kind: "none" };

export interface Preset {
  readonly key: PresetName;
  readonly name: Bilingual;
  readonly blurb: Bilingual;
  /** The full mandate this preset proposes, version left to the proposal. */
  readonly mandate: Omit<Mandate, "version">;
  readonly tradeBasis: Basis;
  /** The TWAP window wanted, when the pools' history made it shorter. */
  readonly twapCappedFrom: number | null;
  /** True when neither the vault's value nor the pool's depth could be read, so no trade size can be suggested. */
  readonly noSize: boolean;
}

const Q96 = 2n ** 96n;

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/**
 * The quote amount that moves the pool's price by `bps` at its in-range depth: the quote side's virtual reserve times
 * (√(1 + bps/10⁴) − 1), plus the pool's fee, which is taken from the amount in before it moves the price.
 */
export function depthFor(pool: PoolDepth, bps: number): bigint {
  const virtualQuote = pool.quoteIsToken0
    ? (pool.liquidity * Q96) / pool.sqrtPriceX96
    : (pool.liquidity * pool.sqrtPriceX96) / Q96;
  const ONE = 10n ** 18n;
  const root = isqrt((10_000n + BigInt(bps)) * 10n ** 32n); // √(1 + bps/1e4) scaled by 1e18
  const moved = (virtualQuote * (root - ONE)) / ONE;
  return (moved * 1_000_000n) / (1_000_000n - BigInt(pool.fee));
}

/** Down to two significant figures: a number a person can read and remember, never above the computed one. */
export function roundDown2(v: bigint): bigint {
  if (v < 100n) return v;
  let scale = 1n;
  while (v / scale >= 100n) scale *= 10n;
  return (v / scale) * scale;
}

/** The end of the day (UTC) 30 days from `now`: limits that need renewing once a month. */
export function monthFrom(now: number): bigint {
  const end = Math.floor(now / DAY) * DAY + 31 * DAY - 1;
  return BigInt(end);
}

export function buildPreset(key: PresetName, x: PresetInput): Preset {
  const s = SHAPES[key];
  const byShare = x.equity !== null && x.equity > 0n ? (x.equity * BigInt(s.tradeShareBps)) / 10_000n : null;
  const byDepth = x.pool !== null && x.pool.liquidity > 0n ? depthFor(x.pool, s.impactBps) : null;
  let trade: bigint;
  let tradeBasis: Basis;
  if (byShare !== null && (byDepth === null || byShare <= byDepth)) {
    trade = roundDown2(byShare);
    tradeBasis = { kind: "share", bps: s.tradeShareBps, of: x.equity ?? 0n };
  } else if (byDepth !== null) {
    trade = roundDown2(byDepth);
    tradeBasis = { kind: "depth", bps: s.impactBps, symbol: x.pool?.symbol ?? "" };
  } else {
    trade = 0n;
    tradeBasis = { kind: "none" };
  }
  const trades = BigInt(s.fixed.maxTradesPerDay);
  const notional = trade * trades;
  // the day's cost ceiling covers every trade paying the pool's fee and the full impact allowed
  const feeBps = x.pool === null ? 30n : BigInt(Math.ceil(x.pool.fee / 100));
  const cost = (notional * (feeBps + BigInt(s.impactBps)) + 9_999n) / 10_000n;
  const twap = Math.min(s.fixed.twapWindow, x.maxTwapWindow);
  return {
    key,
    name: s.name,
    blurb: s.blurb,
    mandate: {
      ...s.fixed,
      twapWindow: twap,
      expiry: monthFrom(x.now),
      maxTradeQuote: trade,
      dailyNotionalQuote: notional,
      dailyCostQuote: cost,
      maxImpactBps: s.impactBps,
    },
    tradeBasis,
    twapCappedFrom: twap < s.fixed.twapWindow ? s.fixed.twapWindow : null,
    noSize: tradeBasis.kind === "none",
  };
}

export function buildPresets(x: PresetInput): Preset[] {
  return PRESETS.map((k) => buildPreset(k, x));
}
