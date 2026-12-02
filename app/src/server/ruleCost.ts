/**
 * One rule's cost, read from the chain (X6, PRD T9): the vault's `RuleFilled` logs for it, the reference feed's tick in
 * the block before each fill, each fill's receipt (gas and data fee) valued at the vault's WHSK pool in its block, and
 * the whole amount quoted as one swap in the block before the first fill. The arithmetic is `lib/rules/cost.ts`. Past
 * blocks never change, so a rule's cost is kept for the process until it fills again.
 */
import "server-only";
import {
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { CHAINS } from "../lib/chains";
import { planCost, weiInQuote, type OneSwap, type PlanCost, type PlanFill } from "../lib/rules/cost";
import { birthBlock } from "./birth";

const LOG_CHUNK = 5_000n;
const RULE_FILLED = parseAbiItem(
  "event RuleFilled(bytes32 indexed ruleId, uint256 amountIn, uint256 amountOut, uint256 filled)",
);
const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
]);
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export interface RuleCostInput {
  readonly ruleId: Hex;
  readonly pool: Address;
  readonly buy: boolean;
}

const g = globalThis as unknown as { __darumaRuleCost?: Map<string, { last: string; cost: PlanCost }> };
const kept = (g.__darumaRuleCost ??= new Map());

async function gasInQuote(client: PublicClient, chainId: number, vault: Address, wei: bigint, block: bigint) {
  const whsk = CHAINS[chainId]?.whsk;
  if (whsk === undefined) throw new Error(`no WHSK known for chain ${chainId}`);
  const pool = await client.readContract({
    address: vault,
    abi: mandateVaultAbi,
    functionName: "poolOfAsset",
    args: [getAddress(whsk)],
    blockNumber: block,
  });
  if (/^0x0{40}$/i.test(pool))
    throw new Error("the vault lists no WHSK pool, so gas cannot be valued in its quote token");
  const [slot0, token0] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0", blockNumber: block }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "token0", blockNumber: block }),
  ]);
  return weiInQuote(wei, slot0[0], token0.toLowerCase() === whsk.toLowerCase());
}

/** The rule's cost, or null while it has no fill. */
export async function readRuleCost(
  client: PublicClient,
  chainId: number,
  vault: Address,
  r: RuleCostInput,
): Promise<PlanCost | null> {
  const head = await client.getBlockNumber();
  const start = await birthBlock(client, vault, head);
  const logs: { block: bigint; index: number; tx: Hex; amountIn: bigint; amountOut: bigint }[] = [];
  for (let from = start; from <= head; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
    const page = await client.getLogs({
      address: vault,
      event: RULE_FILLED,
      args: { ruleId: r.ruleId },
      fromBlock: from,
      toBlock: to,
    });
    for (const l of page)
      logs.push({
        block: l.blockNumber,
        index: l.logIndex,
        tx: l.transactionHash,
        amountIn: l.args.amountIn ?? 0n,
        amountOut: l.args.amountOut ?? 0n,
      });
  }
  logs.sort((a, b) => (a.block === b.block ? a.index - b.index : a.block < b.block ? -1 : 1));
  const firstLog = logs[0];
  if (firstLog === undefined) return null;
  const last = logs.map((l) => l.tx).join(",");
  const key = `${chainId}:${vault.toLowerCase()}:${r.ruleId.toLowerCase()}`;
  const known = kept.get(key);
  if (known !== undefined && known.last === last) return known.cost;

  const at = { blockNumber: firstLog.block } as const;
  const [cfg, quote, feed] = await Promise.all([
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "pools", args: [r.pool], ...at }),
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "QUOTE", ...at }),
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "REFERENCE", ...at }),
  ]);
  const fills: PlanFill[] = [];
  for (const l of logs) {
    const [ref, receipt] = await Promise.all([
      client.readContract({
        address: feed,
        abi: referenceFeedAbi,
        functionName: "read",
        args: [r.pool],
        blockNumber: l.block - 1n,
      }),
      client.getTransactionReceipt({ hash: l.tx }),
    ]);
    const l1 = (receipt as unknown as { l1Fee?: bigint | string | null }).l1Fee;
    const wei = receipt.gasUsed * receipt.effectiveGasPrice + (l1 === undefined || l1 === null ? 0n : BigInt(l1));
    fills.push({
      block: Number(l.block),
      tx: l.tx.toLowerCase(),
      amountIn: l.amountIn,
      amountOut: l.amountOut,
      refTick: Number(ref[0]),
      gasQuote: await gasInQuote(client, chainId, vault, wei, l.block),
    });
  }
  const total = fills.reduce((a, f) => a + f.amountIn, 0n);
  const before = firstLog.block - 1n;
  const quoter = CHAINS[chainId]?.quoterV2;
  let one: OneSwap = { block: Number(before), amountOut: null, why: "no quoter is known for this chain" };
  if (quoter !== undefined) {
    const [tokenIn, tokenOut] = r.buy ? [quote, cfg.asset] : [cfg.asset, quote];
    one = await client
      .simulateContract({
        address: quoter,
        abi: QUOTER_ABI,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn: total, fee: cfg.fee, sqrtPriceLimitX96: 0n }],
        blockNumber: before,
      })
      .then(
        (q): OneSwap => ({
          block: Number(before),
          amountOut: q.result[0],
          why: "quoted through the pool's quoter in the block before the first fill",
        }),
        (e: unknown): OneSwap => {
          // only the quoter's own revert means the pool could not take it; a failed read is not an answer
          if (!(e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError))) throw e;
          return {
            block: Number(before),
            amountOut: null,
            why: "the pool could not take the whole amount in one swap",
          };
        },
      );
  }
  const cost = planCost(r.buy, cfg.assetIsToken0, fills, one);
  kept.set(key, { last, cost });
  return cost;
}
