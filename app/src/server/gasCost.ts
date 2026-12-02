/**
 * The gas each settled decision cost, read from the chain (F9, PRD Q8): the receipts of the decision's own commit,
 * reveal, swap and settlement transactions, the trade's notional from the vault's `Traded` log in the swap's receipt,
 * and HSK's price from the vault's WHSK pool at the decision's block. Receipts and past prices never change once
 * read, so each is kept for the process: a page reads the chain only for decisions it has not seen.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mirrorFresh } from "./mirror";
import { decodeEventLog, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { CHAINS } from "../lib/chains";
import { cycleCost, summarise, type CostSummary, type CycleCost, type PaidTx, type WhskPrice } from "../lib/gasCost";
import type { DecisionFacts } from "./proof";
import type { ForkGas } from "../app/proof/GasSection";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
]);

interface Kept {
  readonly paid: PaidTx;
  readonly notional: bigint | null;
  readonly block: bigint;
}

const g = globalThis as unknown as { __darumaGas?: Map<string, Kept>; __darumaWhskPrice?: Map<string, WhskPrice> };
const receipts = (g.__darumaGas ??= new Map());
const prices = (g.__darumaWhskPrice ??= new Map());

async function receipt(client: PublicClient, vault: Address, tx: Hex): Promise<Kept> {
  const key = tx.toLowerCase();
  const kept = receipts.get(key);
  if (kept !== undefined) return kept;
  const r = await client.getTransactionReceipt({ hash: tx });
  let notional: bigint | null = null;
  for (const log of r.logs) {
    if (log.address.toLowerCase() !== vault.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: mandateVaultAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "Traded") notional = ev.args.notional;
    } catch {
      // another of the vault's events
    }
  }
  const out: Kept = {
    paid: { gasUsed: r.gasUsed, feeWei: r.gasUsed * r.effectiveGasPrice },
    notional,
    block: r.blockNumber,
  };
  receipts.set(key, out);
  return out;
}

async function whskPrice(
  client: PublicClient,
  chainId: number,
  vault: Address,
  block: bigint,
): Promise<WhskPrice | null> {
  const whsk = CHAINS[chainId]?.whsk;
  if (whsk === undefined) return null;
  const key = `${chainId}:${vault.toLowerCase()}:${block}`;
  const kept = prices.get(key);
  if (kept !== undefined) return kept;
  const pool = await client.readContract({
    address: vault,
    abi: mandateVaultAbi,
    functionName: "poolOfAsset",
    args: [getAddress(whsk)],
    blockNumber: block,
  });
  if (/^0x0{40}$/i.test(pool)) return null;
  const [slot0, token0] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0", blockNumber: block }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "token0", blockNumber: block }),
  ]);
  const price = { sqrtPriceX96: slot0[0], whskIsToken0: token0.toLowerCase() === whsk.toLowerCase() };
  prices.set(key, price);
  return price;
}

export interface GasCosts {
  readonly costs: readonly CycleCost[];
  readonly summary: CostSummary;
}

/** The cost of every settled decision among `decisions`, oldest first. */
export async function readGasCosts(
  client: PublicClient,
  chainId: number,
  vault: Address,
  decisions: readonly DecisionFacts[],
): Promise<GasCosts> {
  const costs: CycleCost[] = [];
  for (const d of [...decisions].filter((x) => x.settled !== null).sort((a, b) => a.id - b.id)) {
    const txs = [d.tx.commit, d.tx.reveal, d.tx.swap, d.tx.settle];
    const kept = new Map<string, PaidTx>();
    let notional: bigint | null = null;
    let at: bigint | null = null;
    for (const tx of txs) {
      if (tx === null) continue;
      const k = await receipt(client, vault, tx);
      kept.set(tx.toLowerCase(), k.paid);
      if (tx === d.tx.swap) {
        notional = k.notional;
        at = k.block;
      }
      at ??= k.block;
    }
    const price = at === null ? null : await whskPrice(client, chainId, vault, at);
    costs.push(cycleCost(d.id, txs, kept, d.tx.swap === null ? null : notional, price));
  }
  return { costs, summary: summarise(costs) };
}

/** The one cycle the core's fork test measured (`evidence/gas/fork-133.json`), or null when it is not there. */
export async function readForkGas(dir: string): Promise<ForkGas | null> {
  await mirrorFresh();
  try {
    const v = JSON.parse(await readFile(join(dir, "gas", "fork-133.json"), "utf8")) as Partial<ForkGas>;
    if (
      typeof v.forkBlock !== "number" ||
      typeof v.cycle?.max !== "number" ||
      typeof v.pricedUnits !== "number" ||
      !Array.isArray(v.cycles)
    )
      return null;
    return v as ForkGas;
  } catch {
    return null;
  }
}
