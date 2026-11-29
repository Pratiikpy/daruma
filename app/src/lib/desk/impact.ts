/**
 * How far a swap moves the asset's price in the quote token, from the pool's `sqrtPriceX96` before and after (QuoterV2's
 * `sqrtPriceX96After`). The pool's own price is token1 per token0; the asset's price in quote is that when the asset is
 * token0 and its inverse when it is token1, so a sale of token1 that raises the pool's price lowers the asset's.
 */
export function priceImpactBps(before: bigint, after: bigint, assetIsToken0: boolean): number | null {
  if (before <= 0n || after <= 0n) return null;
  const b2 = before * before;
  const a2 = after * after;
  // the asset's price after over before, scaled by 1e18
  const ratio = assetIsToken0 ? (a2 * 10n ** 18n) / b2 : (b2 * 10n ** 18n) / a2;
  const moved = ratio > 10n ** 18n ? ratio - 10n ** 18n : 10n ** 18n - ratio;
  return Number((moved * 10_000n) / 10n ** 18n);
}
