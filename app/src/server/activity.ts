/**
 * What happened in a window, for the chat's activity answers and for the narration screen (PRD C3, C4): the trades the
 * chain shows (the vault's `Traded`, `StopOut` and `OwnerExit` events), the trades the agent wanted and its kernel
 * refused (rulings in the signed record, verified before they are believed), and the trades sent and not yet on chain
 * (the gateway's journal). Each part says whether it could be read, so a reply never presents a gap as "nothing".
 */
import "server-only";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mandateVaultAbi } from "@daruma/abi";
import { parse as parseRecord, verifyRecord } from "@daruma/verify";
import { getAddress, type Address, type PublicClient } from "viem";
import type { CardFacts } from "../lib/card";
import type { Activity, Fill, Refusal } from "../lib/answer/types";
import type { GatewayConfig } from "./relay";

/**
 * The most blocks one `eth_getLogs` may span: both public RPCs answer 5,000 and refuse 10,000 ("block range too large",
 * probed 2026-11-29 on testnet and mainnet).
 */
const LOG_CHUNK = 5_000n;
/** How far back the activity window reaches: the last day. */
const WINDOW_S = 86_400;

/** Every state of an intent that is sent or about to be and not yet settled (gateway `journal.ts`). */
const PENDING_STATES = [
  "PLANNED",
  "VERIFIED",
  "SIMULATED",
  "NONCE_ASSIGNED",
  "SIGNED",
  "BROADCAST",
  "PENDING",
  "UNKNOWN",
  "CANCELLING",
  "CONFLICT",
] as const;

export interface ActivitySources {
  readonly client: PublicClient;
  readonly card: CardFacts;
  /** The signed record's directory, with its daily `*.jsonl` files; absent when the app is not given one. */
  readonly recordDir?: string;
  /** The record's signing key as published, so a record signed by anyone else is not believed. */
  readonly recordKey?: string;
  readonly gateway?: GatewayConfig;
}

/** The first block of the window: found from the chain's own timestamps, not from an assumed block time. */
async function windowStart(client: PublicClient, head: bigint, headTime: number): Promise<bigint> {
  const probe = head > 1_000n ? head - 1_000n : 0n;
  const then = Number((await client.getBlock({ blockNumber: probe })).timestamp);
  const perBlock = Math.max(0.1, (headTime - then) / Number(head - probe));
  const back = BigInt(Math.ceil(WINDOW_S / perBlock));
  return head > back ? head - back : 0n;
}

async function fillsIn(client: PublicClient, card: CardFacts, from: bigint, to: bigint): Promise<Fill[]> {
  const byPool = new Map(card.positions.map((p) => [getAddress(p.pool), p]));
  const byAsset = new Map(card.positions.map((p) => [getAddress(p.asset), p]));
  const fills: Fill[] = [];
  for (let start = from; start <= to; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > to ? to : start + LOG_CHUNK - 1n;
    const logs = await client.getContractEvents({
      address: getAddress(card.vault),
      abi: mandateVaultAbi,
      fromBlock: start,
      toBlock: end,
    });
    for (const l of logs) {
      if (l.blockNumber === null || l.transactionHash === null) continue;
      if (l.eventName === "Traded") {
        const a = l.args as { pool: Address; buy: boolean; amountIn: bigint; amountOut: bigint };
        const p = byPool.get(getAddress(a.pool));
        if (p === undefined) continue;
        fills.push({
          kind: a.buy ? "buy" : "sell",
          symbol: p.symbol,
          quote: a.buy ? a.amountIn : a.amountOut,
          asset: a.buy ? a.amountOut : a.amountIn,
          assetDecimals: p.assetDecimals,
          block: l.blockNumber,
          tx: l.transactionHash,
        });
      } else if (l.eventName === "StopOut" || l.eventName === "OwnerExit") {
        const a = l.args as { asset: Address; amountIn: bigint; amountOut: bigint };
        const p = byAsset.get(getAddress(a.asset));
        if (p === undefined) continue;
        fills.push({
          kind: l.eventName === "StopOut" ? "stop" : "ownerExit",
          symbol: p.symbol,
          quote: a.amountOut,
          asset: a.amountIn,
          assetDecimals: p.assetDecimals,
          block: l.blockNumber,
          tx: l.transactionHash,
        });
      }
    }
  }
  return fills.reverse(); // newest first
}

/** Refusals in the signed record since `since` (unix seconds); null when the record cannot be read or does not verify. */
export async function refusalsIn(dir: string, since: number, key?: string): Promise<Refusal[] | null> {
  let text: string;
  try {
    const files = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();
    text = files.map((f) => readFileSync(join(dir, f), "utf8")).join("");
  } catch {
    return null;
  }
  const entries = parseRecord(text);
  const verdict = await verifyRecord(entries, key);
  if (!verdict.ok) return null; // a record that does not verify is not evidence of anything
  return entries
    .filter((e) => e.kind === "ruling" && e.body.refused === true && Date.parse(e.at) / 1000 >= since)
    .map((e) => ({
      reason: String(e.body.bindingGate ?? e.body.bindingReason ?? "refused"),
      entry: Number(e.seq),
    }));
}

/** Trades sent by the agent's engine and not yet settled on chain; null when the gateway cannot be asked. */
async function pendingIn(g: GatewayConfig): Promise<number | null> {
  try {
    let n = 0;
    for (const state of PENDING_STATES) {
      const res = await fetch(`${g.url}/v1/intents?state=${state}`, {
        headers: g.token ? { authorization: `Bearer ${g.token}` } : {},
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return null;
      const j = (await res.json()) as { intents?: { kind?: string }[] };
      n += (j.intents ?? []).filter((i) => i.kind === "swap").length;
    }
    return n;
  } catch {
    return null;
  }
}

export async function readActivity(s: ActivitySources): Promise<Activity> {
  const to = s.card.block;
  const from = await windowStart(s.client, to, s.card.blockTime);
  const [fills, refusals, pending] = await Promise.all([
    fillsIn(s.client, s.card, from, to),
    s.recordDir === undefined
      ? Promise.resolve(null)
      : refusalsIn(s.recordDir, s.card.blockTime - WINDOW_S, s.recordKey),
    s.gateway === undefined ? Promise.resolve(null) : pendingIn(s.gateway),
  ]);
  return {
    fills,
    refusals: refusals ?? [],
    pending: pending ?? 0,
    pendingRead: pending !== null,
    fromBlock: from,
    toBlock: to,
    recordRead: refusals !== null,
  };
}
