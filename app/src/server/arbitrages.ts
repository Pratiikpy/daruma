/**
 * Every arbitrage the vault's executor completed (PRD T3, AR4), read from its `Arbitraged` events since the vault was
 * made, block by block after the first scan. Each one settled inside its own transaction: the vault lent nothing and
 * booked the profit, so the event is the whole story and its transaction is the proof.
 */
import "server-only";
import { arbExecutorAbi } from "@daruma/abi";
import { getAddress, type Address, type Hex, type PublicClient } from "viem";
import { birthBlock } from "./birth";

const LOG_CHUNK = 5_000n;

export interface Arbitrage {
  readonly tx: Hex;
  readonly block: bigint;
  readonly asset: Address;
  readonly buyPool: Address;
  readonly sellPool: Address;
  readonly amountIn: bigint;
  readonly assetAmount: bigint;
  readonly profit: bigint;
}

interface Scan {
  to: bigint;
  readonly found: Arbitrage[];
}

const scans: Map<string, Scan> = ((globalThis as unknown as { __darumaArbs?: Map<string, Scan> }).__darumaArbs ??=
  new Map());

/** The executor's arbitrages up to `head`, newest first. */
export async function readArbitrages(
  client: PublicClient,
  vault: Address,
  executor: Address,
  head: bigint,
): Promise<readonly Arbitrage[]> {
  const key = `${await client.getChainId()}:${executor.toLowerCase()}`;
  let s = scans.get(key);
  if (s === undefined) {
    // the executor is made after the vault, so the vault's birth bounds its first event from below
    s = { to: (await birthBlock(client, vault, head)) - 1n, found: [] };
    scans.set(key, s);
  }
  for (let start = s.to + 1n; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > head ? head : start + LOG_CHUNK - 1n;
    const logs = await client.getContractEvents({
      address: executor,
      abi: arbExecutorAbi,
      eventName: "Arbitraged",
      fromBlock: start,
      toBlock: end,
    });
    for (const lg of logs) {
      if (lg.transactionHash === null || lg.blockNumber === null) continue;
      const a = lg.args as Record<string, unknown>;
      s.found.push({
        tx: lg.transactionHash,
        block: lg.blockNumber,
        asset: getAddress(a.asset as string),
        buyPool: getAddress(a.buyPool as string),
        sellPool: getAddress(a.sellPool as string),
        amountIn: a.amountIn as bigint,
        assetAmount: a.assetAmount as bigint,
        profit: a.profit as bigint,
      });
    }
    s.to = end;
  }
  return [...s.found].sort((x, y) => (x.block === y.block ? 0 : x.block > y.block ? -1 : 1));
}
