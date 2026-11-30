/**
 * An owner's exit, built when the button is pressed (F7 security review, M2): the mandate, the pool and its TWAP read
 * at the latest block through the owner's own wallet, a spot quote taken then, and the floor the vault itself would set
 * for a stop (`lib/exits/floor.ts`). The minimum the exit asks for is the higher of the quote less the exit slippage and
 * that TWAP floor, so neither a reading tens of seconds old nor a pool pushed down a moment before sets it.
 */
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { Connected } from "./wallet";
import { CHAINS } from "../lib/chains";
import { exitFloor, exitMinOut, meanTickFromCumulatives } from "../lib/exits/floor";

const POOL_ABI = parseAbi([
  "function fee() view returns (uint24)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

export interface ExitCall {
  readonly to: Address;
  readonly data: Hex;
  readonly minOut: bigint;
  readonly twapFloor: bigint;
}

export async function exitAtClick(
  pub: Connected["pub"],
  chainId: number,
  vault: Address,
  assetIn: Address,
  qty: bigint,
): Promise<ExitCall> {
  const asset = getAddress(assetIn);
  const [m, pool, quote] = await Promise.all([
    pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "currentMandate" }),
    pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "poolOfAsset", args: [asset] }),
    pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "QUOTE" }),
  ]);
  const window = Number(m.twapWindow);
  const [fee, observed] = await Promise.all([
    pub.readContract({ address: pool, abi: POOL_ABI, functionName: "fee" }),
    pub.readContract({ address: pool, abi: POOL_ABI, functionName: "observe", args: [[window, 0]] }),
  ]);
  const [older, newer] = observed[0];
  if (older === undefined || newer === undefined) throw new Error("the pool did not return its price history");
  const tick = meanTickFromCumulatives(older, newer, window);
  const assetIsToken0 = BigInt(asset) < BigInt(getAddress(quote));
  const twapFloor = exitFloor(assetIsToken0, Number(fee), tick, qty, Number(m.exitSlipBps));
  const quoter = CHAINS[chainId]?.quoterV2;
  const quoteOut =
    quoter === undefined
      ? null
      : await pub
          .simulateContract({
            address: quoter,
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn: asset, tokenOut: getAddress(quote), amountIn: qty, fee, sqrtPriceLimitX96: 0n }],
          })
          .then((r) => r.result[0])
          .catch(() => null);
  const minOut = exitMinOut(quoteOut, twapFloor, Number(m.exitSlipBps));
  return {
    to: vault,
    data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "ownerExit", args: [asset, qty, minOut] }),
    minOut,
    twapFloor,
  };
}
