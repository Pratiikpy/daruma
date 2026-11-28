// Fees for one transaction: a fee cap that covers six full blocks of base-fee growth plus a bounded tip, a gas limit
// from the estimate with headroom, and the replacement rule (each fee up by the larger of the bump percentage and 10%
// plus 1 wei, as nodes require, never above the approval's ceiling). Integer wei throughout.
import { baseFeeAfter, clampTip } from "../reads/gas.js";

export interface FeePolicy {
  readonly headroomBlocks: number;
  /** Percent each replacement raises both fees by, at least 10. */
  readonly bumpPct: number;
  /** Gas limit as the estimate times this, in percent. */
  readonly gasHeadroomPct: number;
  readonly gasFloor: bigint;
}

export const DEFAULT_FEES: FeePolicy = Object.freeze({
  headroomBlocks: 6,
  bumpPct: 15,
  gasHeadroomPct: 125,
  gasFloor: 60_000n,
});

export interface Fees {
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export class FeeCeilingError extends Error {
  constructor(need: bigint, ceiling: bigint) {
    super(`FEE_CEILING_EXCEEDED: the fee needed (${need} wei) is above the approval's ceiling (${ceiling} wei)`);
  }
}

/** The first fees for a transaction, from the next block's base fee and the median tip. */
export function initialFees(nextBaseFee: bigint, medianTip: bigint, policy: FeePolicy = DEFAULT_FEES): Fees {
  const tip = clampTip(medianTip);
  return { maxFeePerGas: baseFeeAfter(nextBaseFee, policy.headroomBlocks) + tip, maxPriorityFeePerGas: tip };
}

/** The gas limit: the estimate with headroom, never below the floor. */
export function gasLimitFor(estimate: bigint, policy: FeePolicy = DEFAULT_FEES): bigint {
  const withHeadroom = (estimate * BigInt(policy.gasHeadroomPct) + 99n) / 100n;
  return withHeadroom > policy.gasFloor ? withHeadroom : policy.gasFloor;
}

/** One fee raised for a replacement: by the bump percentage, and at least 10% plus 1 wei. */
export function bumpOne(fee: bigint, bumpPct: number): bigint {
  const byPct = (fee * BigInt(100 + Math.max(10, bumpPct)) + 99n) / 100n;
  const minimum = (fee * 110n) / 100n + 1n;
  return byPct > minimum ? byPct : minimum;
}

/**
 * The fees for a replacement of `prev`, at least as high as what the market now needs, within the ceiling for
 * `gas`. Throws when even the minimum replacement would cross the ceiling: the transaction then waits.
 */
export function bumpedFees(
  prev: Fees,
  market: Fees,
  gas: bigint,
  ceilingWei: bigint,
  policy: FeePolicy = DEFAULT_FEES,
): Fees {
  const tip = [bumpOne(prev.maxPriorityFeePerGas, policy.bumpPct), market.maxPriorityFeePerGas].reduce((a, b) =>
    a > b ? a : b,
  );
  const cap = [bumpOne(prev.maxFeePerGas, policy.bumpPct), market.maxFeePerGas].reduce((a, b) => (a > b ? a : b));
  const maxFeePerGas = cap > tip ? cap : tip;
  const capByCeiling = ceilingWei / gas;
  if (maxFeePerGas > capByCeiling) throw new FeeCeilingError(maxFeePerGas * gas, ceilingWei);
  return { maxFeePerGas, maxPriorityFeePerGas: tip };
}

/** Whether `fees` can be included under `nextBaseFee` with a useful tip. */
export function underpriced(fees: Fees, nextBaseFee: bigint, medianTip: bigint): boolean {
  return fees.maxFeePerGas < nextBaseFee + fees.maxPriorityFeePerGas || fees.maxPriorityFeePerGas < clampTip(medianTip);
}
