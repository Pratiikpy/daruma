/**
 * The least an owner's exit may receive, worked out when the owner presses the button (F7 security review, M2): the
 * vault's own `VaultPricing.exitFloor` at the pool's TWAP, ported line for line and checked against the contract's
 * vectors (`contracts/test/vectors/pricing.json`), beside a spot quote read at that moment. The exit asks for the higher
 * of the two, so a pool pushed down while the quote is read cannot lower what the vault accepts below the TWAP's value,
 * and a reading tens of seconds old is never what the floor rests on.
 */
import { sqrtRatioAtTick } from "../card";

const BPS = 10_000n;
const FEE_UNIT = 1_000_000n;
const MAX_UINT128 = (1n << 128n) - 1n;

/** `FullMath.mulDiv` for the unsigned values these take: the exact product, floored. */
const mulDiv = (a: bigint, b: bigint, d: bigint): bigint => (a * b) / d;

/** `VaultPricing.convert`: `amount` of one side of a pool in units of the other, at `sqrtP` (token1 per token0, Q64.96). */
export function convert(amount: bigint, sqrtP: bigint, fromToken0: boolean): bigint {
  if (sqrtP <= MAX_UINT128) {
    const ratioX192 = sqrtP * sqrtP;
    return fromToken0 ? mulDiv(ratioX192, amount, 1n << 192n) : mulDiv(1n << 192n, amount, ratioX192);
  }
  const ratioX128 = mulDiv(sqrtP, sqrtP, 1n << 64n);
  return fromToken0 ? mulDiv(ratioX128, amount, 1n << 128n) : mulDiv(1n << 128n, amount, ratioX128);
}

/** `VaultPricing.valueAtTick`: the quote-token value of `amount` of the asset at `tick`. */
export function valueAtTick(assetIsToken0: boolean, tick: number, amount: bigint): bigint {
  return convert(amount, sqrtRatioAtTick(tick), assetIsToken0);
}

/** `VaultPricing.exitFloor`: the asset's value at the TWAP, less the pool's fee and the mandate's exit slippage. */
export function exitFloor(assetIsToken0: boolean, fee: number, anchorTick: number, sold: bigint, exitSlipBps: number) {
  const atAnchor = valueAtTick(assetIsToken0, anchorTick, sold);
  return mulDiv(atAnchor, (FEE_UNIT - BigInt(fee)) * (BPS - BigInt(exitSlipBps)), FEE_UNIT * BPS);
}

/**
 * The mean tick from two tick cumulatives `window` seconds apart, rounded toward negative infinity as the vault's
 * `Twap.meanTick` does. Copied from the gateway (`gateway/src/reads/twap.ts`), which is checked against the contract.
 */
export function meanTickFromCumulatives(cumulativeOlder: bigint, cumulativeNewer: bigint, window: number): number {
  if (!Number.isInteger(window) || window <= 0) throw new Error("a TWAP window is a positive whole number of seconds");
  const span = BigInt(window);
  const delta = cumulativeNewer - cumulativeOlder;
  let tick = delta / span;
  if (delta < 0n && delta % span !== 0n) tick -= 1n;
  return Number(tick);
}

/** What an exit asks for: the spot quote less the exit slippage, never below the TWAP floor. */
export function exitMinOut(quoteOut: bigint | null, twapFloor: bigint, exitSlipBps: number): bigint {
  const fromQuote = quoteOut === null ? 0n : (quoteOut * (BPS - BigInt(exitSlipBps))) / BPS;
  return fromQuote > twapFloor ? fromQuote : twapFloor;
}
