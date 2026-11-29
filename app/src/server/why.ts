/**
 * What a "why" answer reads (PRD C7): the signed record (verified), the latest trade the vault's events show in the
 * last day, and the note its decision revealed in the decision book, which anyone can read on chain.
 */
import "server-only";
import { decisionBookAbi, mandateVaultAbi } from "@daruma/abi";
import { getAddress, type PublicClient } from "viem";
import type { CardFacts } from "../lib/card";
import { readRecord } from "../lib/answer/record";
import type { WhyFacts } from "../lib/answer/why";
import { readActivity } from "./activity";
import { readSignedRecord, recordFromEnv } from "./record";

/** How far around the trade's block the book's `Revealed` event is looked for: it is revealed before the swap. */
const REVEAL_LOOKBACK = 4_900n;

export async function readWhyFacts(client: PublicClient, card: CardFacts): Promise<WhyFacts> {
  const src = recordFromEnv();
  const [entries, activity] = await Promise.all([
    src === null ? Promise.resolve(null) : readSignedRecord(src),
    readActivity({ client, card }),
  ]);
  const lastFill = activity.fills.find((f) => f.kind === "buy" || f.kind === "sell") ?? activity.fills[0] ?? null;
  let revealed: WhyFacts["revealed"] = null;
  if (lastFill?.decisionId !== undefined) {
    const book = await client.readContract({
      address: getAddress(card.vault),
      abi: mandateVaultAbi,
      functionName: "BOOK",
      blockNumber: card.block,
    });
    const logs = await client.getContractEvents({
      address: book,
      abi: decisionBookAbi,
      eventName: "Revealed",
      args: { id: lastFill.decisionId },
      fromBlock: lastFill.block > REVEAL_LOOKBACK ? lastFill.block - REVEAL_LOOKBACK : 0n,
      toBlock: lastFill.block,
    });
    const r = logs.at(-1)?.args as { note?: { probBps?: number }; text?: string } | undefined;
    if (r?.text !== undefined) revealed = { text: r.text, probBps: Number(r.note?.probBps ?? 0) };
  }
  const pools = new Map(card.positions.map((p) => [p.pool.toLowerCase(), p]));
  return {
    record: entries === null ? null : readRecord(entries),
    lastFill,
    revealed,
    quoteDecimals: card.quoteDecimals,
    quoteSymbol: card.quoteSymbol,
    symbolOf: (pool) => pools.get(pool.toLowerCase())?.symbol ?? null,
    decimalsOf: (pool) => pools.get(pool.toLowerCase())?.assetDecimals ?? 18,
  };
}
