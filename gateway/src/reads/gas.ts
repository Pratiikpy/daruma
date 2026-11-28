// The fee view: the next base fee, recent priority tips by percentile, and a suggested EIP-1559 pair. HSK Chain's base
// fee sat at 500 gwei and the median tip at zero in E1 probe P3, so the suggestion is bounded rather than adaptive:
// a tip of at least 1 wei and at most 2 gwei, and a fee cap that covers six full blocks of base-fee growth.
import type { BlockRef, ChainClient } from "../chain/client.js";

export interface GasView {
  readonly block: BlockRef;
  readonly baseFeeWei: bigint;
  readonly nextBaseFeeWei: bigint;
  readonly priorityWei: { readonly p25: bigint; readonly p50: bigint; readonly p75: bigint };
  readonly suggested: { readonly maxFeePerGasWei: bigint; readonly maxPriorityFeePerGasWei: bigint };
  /** Whether the OP Stack data-fee oracle has code: the data fee is then read from each receipt (E1 probe P2). */
  readonly l1FeeOracle: boolean;
}

export const FEE_POLICY = Object.freeze({
  minPriorityWei: 1n,
  maxPriorityWei: 2_000_000_000n,
  baseFeeHeadroomBlocks: 6,
});

const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F" as const;

/** The base fee after `blocks` full blocks: each may raise it by an eighth (EIP-1559), rounded up. */
export function baseFeeAfter(baseFee: bigint, blocks: number): bigint {
  let fee = baseFee;
  for (let i = 0; i < blocks; i++) fee = (fee * 9n + 7n) / 8n;
  return fee;
}

export function clampTip(tip: bigint): bigint {
  if (tip < FEE_POLICY.minPriorityWei) return FEE_POLICY.minPriorityWei;
  if (tip > FEE_POLICY.maxPriorityWei) return FEE_POLICY.maxPriorityWei;
  return tip;
}

/** The fee view at the head: one `eth_feeHistory` over the last 20 blocks. */
export async function readGas(client: ChainClient): Promise<GasView> {
  const block = await client.head();
  const history = await client.public.getFeeHistory({
    blockCount: 20,
    blockNumber: block.number,
    rewardPercentiles: [25, 50, 75],
  });
  const rewards = history.reward ?? [];
  const median = (k: number): bigint => {
    const column = rewards.map((r) => r[k] ?? 0n).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    return column[Math.floor(column.length / 2)] ?? 0n;
  };
  const base = history.baseFeePerGas[history.baseFeePerGas.length - 2] ?? 0n;
  const next = history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? base;
  const tip = clampTip(median(1));
  const oracleCode = await client.public.getCode({ address: GAS_PRICE_ORACLE, blockNumber: block.number });
  return {
    block,
    baseFeeWei: base,
    nextBaseFeeWei: next,
    priorityWei: { p25: median(0), p50: median(1), p75: median(2) },
    suggested: {
      maxFeePerGasWei: baseFeeAfter(next, FEE_POLICY.baseFeeHeadroomBlocks) + tip,
      maxPriorityFeePerGasWei: tip,
    },
    l1FeeOracle: oracleCode !== undefined && oracleCode !== "0x",
  };
}
