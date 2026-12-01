/**
 * What a decision cost in gas (F9, PRD Q8), from the receipts of its own transactions: the commit, the reveal, the swap
 * the vault ran (a trade) and the settlement. A transaction carrying two steps is paid for once. The fee is valued in
 * the quote token at the vault's WHSK pool at the decision's block, and for a trade set against its notional, the share
 * the kernel caps (`gas_share_max_bps`, 2% of a buy). The same reading as the core's `analysis gas`.
 */
import { convert } from "./exits/floor";

/** The kernel's ceiling on gas as a share of a buy's notional (`core/src/daruma_core/kernel/types.py` Policy). */
export const GAS_SHARE_MAX_BPS = 200;

export interface PaidTx {
  readonly gasUsed: bigint;
  /** `gasUsed · effectiveGasPrice`, in wei of HSK. */
  readonly feeWei: bigint;
}

export interface CycleCost {
  readonly id: number;
  readonly trade: boolean;
  /** How many distinct transactions the decision sent. */
  readonly txs: number;
  readonly gasUsed: bigint;
  readonly feeWei: bigint;
  /** The fee in the quote token's smallest unit; null when the HSK price could not be read. */
  readonly feeQuote: bigint | null;
  /** The trade's notional in the quote token's smallest unit (the vault's `Traded` event); null for a refusal. */
  readonly notional: bigint | null;
  /** The fee as a share of the notional, in basis points, rounded up; null for a refusal or without a price. */
  readonly shareBps: number | null;
  /** Whether the share is under one basis point, which `shareBps` rounds up to 1. */
  readonly shareUnderOneBps: boolean;
}

export interface WhskPrice {
  /** The WHSK pool's `sqrtPriceX96` (token1 per token0). */
  readonly sqrtPriceX96: bigint;
  readonly whskIsToken0: boolean;
}

/** One decision's cost from its transactions' receipts (by hash; a hash may repeat across steps). */
export function cycleCost(
  id: number,
  txs: readonly (string | null)[],
  paid: ReadonlyMap<string, PaidTx>,
  notional: bigint | null,
  price: WhskPrice | null,
): CycleCost {
  const distinct = [...new Set(txs.filter((t): t is string => t !== null).map((t) => t.toLowerCase()))];
  let gasUsed = 0n;
  let feeWei = 0n;
  for (const tx of distinct) {
    const p = paid.get(tx);
    if (p === undefined) throw new Error(`no receipt for ${tx}`);
    gasUsed += p.gasUsed;
    feeWei += p.feeWei;
  }
  const feeQuote = price === null ? null : convert(feeWei, price.sqrtPriceX96, price.whskIsToken0);
  const shareBps =
    feeQuote === null || notional === null || notional === 0n
      ? null
      : Number((feeQuote * 10_000n + notional - 1n) / notional);
  const shareUnderOneBps = feeQuote !== null && notional !== null && notional > 0n && feeQuote * 10_000n < notional;
  return {
    id,
    trade: notional !== null,
    txs: distinct.length,
    gasUsed,
    feeWei,
    feeQuote,
    notional,
    shareBps,
    shareUnderOneBps,
  };
}

export interface CostSummary {
  readonly trades: number;
  readonly refusals: number;
  /** The median gas units of a trade's cycle, and of a refusal's; null when there is none of that kind. */
  readonly tradeGas: bigint | null;
  readonly refusalGas: bigint | null;
  /** The largest share of a trade's notional any trade's gas took, in basis points. */
  readonly worstShareBps: number | null;
}

const median = (xs: readonly bigint[]): bigint | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as bigint) : ((s[mid - 1] as bigint) + (s[mid] as bigint)) / 2n;
};

export function summarise(costs: readonly CycleCost[]): CostSummary {
  const trades = costs.filter((c) => c.trade);
  const refusals = costs.filter((c) => !c.trade);
  const shares = trades.map((c) => c.shareBps).filter((s): s is number => s !== null);
  return {
    trades: trades.length,
    refusals: refusals.length,
    tradeGas: median(trades.map((c) => c.gasUsed)),
    refusalGas: median(refusals.map((c) => c.gasUsed)),
    worstShareBps: shares.length === 0 ? null : Math.max(...shares),
  };
}
