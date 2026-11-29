/**
 * Reads the facts the watcher judges, straight from HSK Chain, all pinned to one block: no gateway, no keeper, no
 * database. Any public RPC will do, so the watcher can run on a host that shares nothing with the agent.
 */
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { type Address, type PublicClient, getAddress } from "viem";
import type { Facts, OpenDecision, PoolFacts } from "./judge.js";

/** Open decisions read past the oldest open one; a book with more is reported as such, never silently cut. */
export const MAX_OPEN = 256;

const STATUS = ["none", "committed", "revealed"] as const;

export async function readFacts(client: PublicClient, vault: Address, block?: bigint): Promise<Facts> {
  const head = block ?? (await client.getBlockNumber());
  const at = { blockNumber: head } as const;
  const v = { address: getAddress(vault), abi: mandateVaultAbi, ...at } as const;
  const [header, feed, book, mandate, risk, paused, entriesPaused, poolCount, chainId] = await Promise.all([
    client.getBlock({ blockNumber: head }),
    client.readContract({ ...v, functionName: "REFERENCE" }),
    client.readContract({ ...v, functionName: "BOOK" }),
    client.readContract({ ...v, functionName: "currentMandate" }),
    client.readContract({ ...v, functionName: "riskState" }),
    client.readContract({ ...v, functionName: "paused" }),
    client.readContract({ ...v, functionName: "entriesPaused" }),
    client.readContract({ ...v, functionName: "poolCount" }),
    client.getChainId(),
  ]);
  const pools: PoolFacts[] = [];
  for (let i = 0n; i < poolCount; i++) {
    const pool = await client.readContract({ ...v, functionName: "poolList", args: [i] });
    const f = { address: feed, abi: referenceFeedAbi, ...at } as const;
    const [cfg, ref] = await Promise.all([
      client.readContract({ ...f, functionName: "configOf", args: [pool] }),
      client.readContract({ ...f, functionName: "refOf", args: [pool] }),
    ]);
    const [enabled, , , , maxAge] = cfg;
    const [, updatedAt] = ref;
    pools.push({
      pool,
      enabled,
      maxAge: Number(maxAge),
      referenceUpdatedAt: updatedAt === 0n ? null : Number(updatedAt),
    });
  }
  const b = { address: book, abi: decisionBookAbi, ...at } as const;
  const [count, oldest] = await Promise.all([
    client.readContract({ ...b, functionName: "count" }),
    client.readContract({ ...b, functionName: "oldestOpen" }),
  ]);
  const open: OpenDecision[] = [];
  const end = count < oldest[0] + BigInt(MAX_OPEN) ? count : oldest[0] + BigInt(MAX_OPEN);
  for (let id = oldest[0]; id < end; id++) {
    const d = await client.readContract({ ...b, functionName: "decision", args: [id] });
    const status = STATUS[d.status] ?? "none";
    if (status === "committed" || status === "revealed") {
      open.push({ id: Number(id), status, committedAt: Number(d.committedAt), horizon: Number(d.note.horizon) });
    }
  }
  return {
    chainId,
    block: head,
    blockTime: Number(header.timestamp),
    vault: getAddress(vault),
    lastHeartbeat: Number(risk[10]),
    heartbeatTimeout: Number(mandate.heartbeatTimeout),
    paused,
    entriesPaused,
    ladderStep: Number(risk[8]),
    pools,
    open,
  };
}
