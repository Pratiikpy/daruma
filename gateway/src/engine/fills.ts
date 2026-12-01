// A fill is booked only from on-chain evidence that agrees (research/harvest/CHAIN_LAYER_SPEC.md section 12; ARGUS
// `confirm.py`'s two-record rule, own-argus-local.md 3.6): the vault's own `Traded` event, the ERC-20 `Transfer` logs
// in the same receipt, and the vault's balance change between the block before and the inclusion block. All three must
// agree to the unit; any difference is DISAGREED and halts the engine. Nothing is ever taken from a quote.
import { decodeEventLog, getAddress, maxUint256, parseAbiItem, type Address, type TransactionReceipt } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { erc20Abi, v3PoolAbi } from "../chain/abis.js";
import type { ChainClient } from "../chain/client.js";
import type { Terms, Wiring } from "./calls.js";

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

export interface FillEvidence {
  readonly verdict: "CONFIRMED" | "DISAGREED" | "UNCORROBORATED";
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly sources: {
    readonly traded: { amountIn: bigint; amountOut: bigint } | null;
    readonly transfers: { amountIn: bigint; amountOut: bigint };
    readonly balances: { amountIn: bigint; amountOut: bigint } | null;
    readonly tokenIn: Address;
    readonly tokenOut: Address;
  };
}

/** The calls that move the vault's tokens, and so have a fill: a swap, and a stop's exit. */
export function hasFill(kind: string): boolean {
  return kind === "swap" || kind === "stopOut" || kind === "ruleFill";
}

/**
 * Read the three records of an included swap or stop exit and judge whether they agree. A swap's own record is the
 * vault's `Traded` event for its decision; a stop's is its `StopOut` event for the asset, called by the agent.
 */
export async function reconcileFill(
  client: ChainClient,
  w: Wiring,
  terms: Terms,
  r: TransactionReceipt,
): Promise<FillEvidence> {
  if (terms.kind !== "swap" && terms.kind !== "stopOut" && terms.kind !== "ruleFill")
    throw new Error("only a swap, a rule's fill or a stop exit has a fill");
  const block = r.blockNumber;
  const quote = getAddress(
    (await client.public.readContract({
      address: w.vault,
      abi: mandateVaultAbi,
      functionName: "QUOTE",
      blockNumber: block,
    })) as Address,
  );
  let asset: Address;
  let buy: boolean;
  if (terms.kind === "swap" || terms.kind === "ruleFill") {
    const t = terms.kind === "swap" ? terms.trade : terms.rule;
    const [token0, token1] = await Promise.all([
      client.public.readContract({ address: t.pool, abi: v3PoolAbi, functionName: "token0", blockNumber: block }),
      client.public.readContract({ address: t.pool, abi: v3PoolAbi, functionName: "token1", blockNumber: block }),
    ]);
    asset = getAddress(token0) === quote ? getAddress(token1) : getAddress(token0);
    buy = t.buy;
  } else {
    asset = getAddress(terms.asset);
    buy = false;
  }
  const tokenIn = buy ? quote : asset;
  const tokenOut = buy ? asset : quote;
  const vault = getAddress(w.vault);

  // 1. the vault's own account of the trade
  let traded: { amountIn: bigint; amountOut: bigint } | null = null;
  for (const log of r.logs) {
    if (getAddress(log.address) !== vault) continue;
    try {
      const ev = decodeEventLog({ abi: mandateVaultAbi, data: log.data, topics: log.topics });
      if (terms.kind === "swap" && ev.eventName === "Traded") {
        const a = ev.args as unknown as { amountIn: bigint; amountOut: bigint; decisionId: bigint };
        if (a.decisionId === terms.trade.decisionId) traded = { amountIn: a.amountIn, amountOut: a.amountOut };
      }
      // a rule's fill names no decision (`NO_DECISION`): its own record is the Traded of that amount in this receipt
      if (terms.kind === "ruleFill" && ev.eventName === "Traded") {
        const a = ev.args as unknown as { amountIn: bigint; amountOut: bigint; decisionId: bigint };
        if (a.decisionId === maxUint256 && a.amountIn === terms.amountIn)
          traded = { amountIn: a.amountIn, amountOut: a.amountOut };
      }
      if (terms.kind === "stopOut" && ev.eventName === "StopOut") {
        const a = ev.args as unknown as { asset: Address; caller: Address; amountIn: bigint; amountOut: bigint };
        if (getAddress(a.asset) === asset && getAddress(a.caller) === getAddress(w.agent)) {
          traded = { amountIn: a.amountIn, amountOut: a.amountOut };
        }
      }
    } catch {
      // another of the vault's events
    }
  }

  // 2. the token transfers in the receipt
  let sentIn = 0n;
  let receivedOut = 0n;
  for (const log of r.logs) {
    const addr = getAddress(log.address);
    if (addr !== tokenIn && addr !== tokenOut) continue;
    let ev;
    try {
      ev = decodeEventLog({ abi: [transferEvent], data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    const { from, to, value } = ev.args;
    if (addr === tokenIn && getAddress(from) === vault) sentIn += value;
    if (addr === tokenOut && getAddress(to) === vault) receivedOut += value;
  }

  // 3. the vault's balances before and after
  let balances: { amountIn: bigint; amountOut: bigint } | null = null;
  try {
    const read = (token: Address, at: bigint) =>
      client.public.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [vault],
        blockNumber: at,
      });
    const [inBefore, inAfter, outBefore, outAfter] = await Promise.all([
      read(tokenIn, block - 1n),
      read(tokenIn, block),
      read(tokenOut, block - 1n),
      read(tokenOut, block),
    ]);
    // other transactions in the same block may move the vault's balances too (a donation, a stop anyone may call):
    // their transfers, read from the block's own logs, are taken out, so the balance change measured is this
    // transaction's alone
    const others = await client.public.getLogs({
      address: [tokenIn, tokenOut],
      event: transferEvent,
      fromBlock: block,
      toBlock: block,
    });
    let otherIn = 0n;
    let otherOut = 0n;
    for (const log of others) {
      if (log.transactionHash === r.transactionHash) continue;
      const { from, to, value } = log.args as { from: Address; to: Address; value: bigint };
      const token = getAddress(log.address);
      const delta = (getAddress(to) === vault ? value : 0n) - (getAddress(from) === vault ? value : 0n);
      if (token === tokenIn) otherIn += delta;
      if (token === tokenOut) otherOut += delta;
    }
    balances = { amountIn: inBefore - inAfter + otherIn, amountOut: outAfter - outBefore - otherOut };
  } catch {
    // an endpoint without state at the block before: the gap is recorded, not filled in
  }

  const transfers = { amountIn: sentIn, amountOut: receivedOut };
  const records = [traded, transfers, balances].filter((x): x is { amountIn: bigint; amountOut: bigint } => x !== null);
  const agree = records.every((x) => x.amountIn === transfers.amountIn && x.amountOut === transfers.amountOut);
  // a successful swap always emits Traded for its decision, and a stop exit StopOut: an absence is a disagreement
  const verdict = !agree || traded === null ? "DISAGREED" : balances === null ? "UNCORROBORATED" : "CONFIRMED";
  return {
    verdict,
    amountIn: transfers.amountIn,
    amountOut: transfers.amountOut,
    sources: { traded, transfers, balances, tokenIn, tokenOut },
  };
}
