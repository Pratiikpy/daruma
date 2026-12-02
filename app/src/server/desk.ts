/**
 * Everything the desk shows, read from HSK Chain, the signed record and the recorder's spread view (PRODUCT 4.4):
 *
 * - the live card at the latest block (equity, today, positions at both marks);
 * - the risk state the panel needs beyond the card (`riskState`, each position's `reentryAfter`, the full mandate);
 * - from the vault's, the decision book's and the reference feed's events since the vault was made: money put in and
 *   taken out, the trading cost the vault booked on each `Traded`, and the gas of every transaction the agent or the
 *   keeper sent (`gasUsed × effectiveGasPrice` plus the receipt's L1 data fee), read once and then block by block;
 * - the vault's value at evenly spaced past blocks, for the time-weighted return and the drawdown;
 * - the spread watch the recorder wrote (`evidence/view/spread.json`) and its age;
 * - the decisions in the signed record.
 */
import "server-only";
import type { TwinView } from "../lib/twin";
import { birthBlock } from "./birth";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mirrorFresh } from "./mirror";
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { buildCard, deadMan, type LiveCard } from "../lib/card";
import type { Mandate } from "../lib/controls/mandate";
import { countDecisions, deskDecisions, type DecisionCounts, type DeskDecision } from "../lib/desk/decisions";
import { gridBlocks, performance, type Flow, type Performance, type Sample } from "../lib/desk/performance";
import { gauges, protections, type Gauge, type Protection } from "../lib/desk/risk";
import { cachedReader, type Reading } from "./cached";
import { readPositions, type PositionLine } from "./limits";
import { readCardFacts } from "./read";
import { readRecord, recordFromEnv } from "./record";

const LOG_CHUNK = 5_000n;
const SAMPLES = 32;
/** A spread view older than this is shown as stale: the recorder writes one a minute. */
export const SPREAD_STALE_MS = 3 * 60_000;
const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function fee() view returns (uint24)",
]);

export interface CostTotals {
  /** The trading cost the vault booked on its trades (`Traded.cost`), quote units, and how many trades. */
  readonly tradingCost: bigint;
  readonly trades: number;
  /** Gas the agent and the keeper paid, in wei of HSK, and over how many transactions. */
  readonly gasWei: bigint;
  readonly txs: number;
}

export interface SpreadView {
  /** The chain the recorder read (it watches mainnet HSKSwap). */
  readonly chainId?: number;
  readonly frame: string;
  readonly atMs: number;
  readonly block: number;
  readonly rows: readonly Record<string, unknown>[];
  readonly skipped: readonly { pool: string; why: string }[];
  readonly registry: { readonly verified: boolean; readonly why?: string; readonly entries?: number };
  /** The best atomic arbitrage between HSKSwap and the other DEXs at the frame's block (AR4), quote units. */
  readonly arb?: ArbView | null;
}

export interface ArbView {
  readonly gasQuote: number | null;
  readonly gasUnits: number;
  readonly directions: number;
  readonly best: {
    readonly buy: string;
    readonly sell: string;
    readonly asset: string;
    readonly amountIn: number;
    readonly gross: number;
  } | null;
  readonly missing: readonly string[];
}

export interface DeskFacts {
  readonly block: bigint;
  readonly card: LiveCard;
  readonly mandate: Mandate;
  readonly perf: Performance;
  readonly costs: CostTotals;
  /** HSK's world price from the latest spread view, to value gas, with when it was read; null without one. */
  readonly hskUsd: { readonly mid: string; readonly atMs: number } | null;
  readonly gauges: readonly Gauge[];
  readonly protections: readonly Protection[];
  readonly closes: readonly PositionLine[];
  readonly positionsAge: Readonly<Record<string, number>>;
  readonly spread: { readonly view: SpreadView | null; readonly why: string | null };
  readonly decisions: readonly DeskDecision[] | null;
  readonly counts: DecisionCounts | null;
  readonly recordWhy: string | null;
  readonly createdAt: number;
  /** Each listed pool's asset, for naming a decision by its pool. */
  readonly pools: Readonly<Record<string, { readonly symbol: string; readonly decimals: number }>>;
}

// ------------------------------------------------------------------------------------------------ the scan

interface Scan {
  readonly from: bigint;
  to: bigint;
  flows: Flow[];
  tradingCost: bigint;
  trades: number;
  gasWei: bigint;
  txs: number;
  seen: Set<string>;
  values: Map<string, bigint | null>;
  /** Block times already read: a past block's time never changes. */
  times: Map<string, number>;
  /** Every address whose gas counts: the keeper and each agent key the vault has had. */
  senders: Set<string>;
  /** The vault's fixed wiring (immutables), read once. */
  book: Address | null;
  feed: Address | null;
}

interface Store {
  readonly scans: Map<string, Scan>;
}
const store: Store = ((globalThis as unknown as { __darumaDesk?: Store }).__darumaDesk ??= { scans: new Map() });

/**
 * Value a token amount in quote units at the pool's price at that block; the quote token is itself. Null for another
 * token whose pool the vault no longer lists: its worth is not known, and a guess of zero would misstate the return.
 */
async function flowValue(
  client: PublicClient,
  quote: Address,
  token: Address,
  amount: bigint,
  pools: ReadonlyMap<Address, Address>,
  block: bigint,
): Promise<bigint | null> {
  if (token === quote) return amount;
  const pool = pools.get(token);
  if (pool === undefined) return null;
  const [sqrt] = await client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0", blockNumber: block });
  const token0 = BigInt(token) < BigInt(quote);
  // price of token0 in token1 is (sqrt / 2^96)^2
  const Q192 = 2n ** 192n;
  return token0 ? (amount * sqrt * sqrt) / Q192 : (amount * Q192) / (sqrt * sqrt);
}

async function scan(
  client: PublicClient,
  vault: Address,
  head: bigint,
  quote: Address,
  pools: ReadonlyMap<Address, Address>,
): Promise<Scan> {
  const key = `${await client.getChainId()}:${vault}`;
  let s = store.scans.get(key);
  if (s === undefined) {
    const from = await birthBlock(client, vault, head);
    s = {
      from,
      to: from - 1n,
      flows: [],
      tradingCost: 0n,
      trades: 0,
      gasWei: 0n,
      txs: 0,
      seen: new Set(),
      values: new Map(),
      times: new Map(),
      senders: new Set(),
      book: null,
      feed: null,
    };
    store.scans.set(key, s);
  }
  const at = { blockNumber: head } as const;
  if (s.book === null || s.feed === null) {
    const [b, f] = await Promise.all([
      client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "BOOK", ...at }),
      client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "REFERENCE", ...at }),
    ]);
    s.book = getAddress(b);
    s.feed = getAddress(f);
  }
  const { book, feed } = s;
  const [keeper, agentNow] = await Promise.all([
    client.readContract({ address: feed, abi: referenceFeedAbi, functionName: "keeper", ...at }),
    client.readContract({ address: vault, abi: mandateVaultAbi, functionName: "agent", ...at }),
  ]);
  const senders = s.senders;
  senders.add(getAddress(keeper));
  if (!/^0x0{40}$/i.test(agentNow)) senders.add(getAddress(agentNow));
  for (let start = s.to + 1n; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > head ? head : start + LOG_CHUNK - 1n;
    const range = { fromBlock: start, toBlock: end } as const;
    const [vl, bl, fl] = await Promise.all([
      client.getContractEvents({ address: vault, abi: mandateVaultAbi, ...range }),
      client.getContractEvents({ address: book, abi: decisionBookAbi, ...range }),
      client.getContractEvents({ address: feed, abi: referenceFeedAbi, ...range }),
    ]);
    const txs = new Set<Hex>();
    for (const l of vl) {
      if (l.blockNumber === null || l.transactionHash === null) continue;
      txs.add(l.transactionHash);
      const a = l.args as Record<string, unknown>;
      if (l.eventName === "Deposited" || l.eventName === "Withdrawn") {
        const v = await flowValue(
          client,
          quote,
          getAddress(a.token as string),
          a.amount as bigint,
          pools,
          l.blockNumber,
        );
        s.flows.push({ block: l.blockNumber, amount: v === null ? null : l.eventName === "Deposited" ? v : -v });
      } else if (l.eventName === "Traded") {
        s.tradingCost += a.cost as bigint;
        s.trades += 1;
      } else if (l.eventName === "AgentSet") {
        senders.add(getAddress(a.agent as string));
      }
    }
    for (const l of [...bl, ...fl]) if (l.transactionHash !== null) txs.add(l.transactionHash);
    for (const tx of txs) {
      if (s.seen.has(tx)) continue;
      s.seen.add(tx);
      const r = await client.getTransactionReceipt({ hash: tx });
      if (!senders.has(getAddress(r.from))) continue;
      // the L1 data fee an OP-stack chain adds to the receipt (HSK_FACTS T11: "including the data fee")
      const l1 = (r as unknown as { l1Fee?: bigint | string | null }).l1Fee;
      const l1Fee = l1 === undefined || l1 === null ? 0n : BigInt(l1);
      s.gasWei += r.gasUsed * r.effectiveGasPrice + l1Fee;
      s.txs += 1;
    }
    s.to = end;
  }
  return s;
}

async function timeOf(client: PublicClient, s: Scan, b: bigint): Promise<number> {
  const k = b.toString();
  const known = s.times.get(k);
  if (known !== undefined) return known;
  const t = Number((await client.getBlock({ blockNumber: b })).timestamp);
  s.times.set(k, t);
  return t;
}

async function valuesAt(client: PublicClient, vault: Address, s: Scan, head: bigint): Promise<Sample[]> {
  const blocks = gridBlocks(s.from, head, SAMPLES);
  const out: Sample[] = [];
  await Promise.all(
    blocks.map(async (b) => {
      const k = b.toString();
      if (!s.values.has(k)) {
        const v = await client
          .readContract({ address: vault, abi: mandateVaultAbi, functionName: "nav", blockNumber: b })
          .catch(() => null);
        s.values.set(k, v);
      }
      out.push({ block: b, time: await timeOf(client, s, b), value: s.values.get(k) ?? null });
    }),
  );
  return out;
}

// ------------------------------------------------------------------------------------------------ the spread view

export function evidenceDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.DARUMA_EVIDENCE_DIR ?? join(process.cwd(), "..", "evidence");
}

/** The governed and ungoverned twin the core wrote (`python -m daruma_core.analysis twin`), or why there is none. */
export async function readTwin(dir: string): Promise<{ view: TwinView | null; why: string | null }> {
  await mirrorFresh();
  try {
    const view = JSON.parse(await readFile(join(dir, "view", "twin.json"), "utf8")) as TwinView;
    if (!Array.isArray(view.rows) || typeof view.frames !== "number")
      return { view: null, why: "the twin's view is malformed" };
    return { view, why: null };
  } catch {
    return { view: null, why: "the twin has not been computed for this evidence" };
  }
}

export async function readSpread(dir: string): Promise<{ view: SpreadView | null; why: string | null }> {
  await mirrorFresh();
  try {
    const view = JSON.parse(await readFile(join(dir, "view", "spread.json"), "utf8")) as SpreadView;
    if (typeof view.atMs !== "number" || !Array.isArray(view.rows))
      return { view: null, why: "the spread view is malformed" };
    return { view, why: null };
  } catch {
    return { view: null, why: "no spread view: the recorder has not written one" };
  }
}

// ------------------------------------------------------------------------------------------------ the desk

/** The desk waits this long for a first reading (a cold scan reads every receipt) and this long once it has one. */
export const DESK_DEADLINE_MS = 12_000;
export const DESK_DEADLINE_WITH_LAST_MS = 4_000;

const reader = cachedReader("desk", readDeskFacts, DESK_DEADLINE_MS, DESK_DEADLINE_WITH_LAST_MS);

export type DeskRead = Reading<DeskFacts>;

export function readDesk(client: PublicClient, vault: Address, deadlineMs?: number): Promise<DeskRead> {
  return reader.read(client, vault, deadlineMs);
}

export function warmDesk(client: PublicClient, vault: Address): void {
  reader.warm(client, vault);
}

export async function readDeskFacts(client: PublicClient, vault: Address): Promise<DeskFacts> {
  const head = await client.getBlockNumber();
  const facts = await readCardFacts(client, vault, head);
  const card = buildCard(facts);
  const v = { address: getAddress(vault), abi: mandateVaultAbi, blockNumber: head } as const;
  const [risk, mandate, quote] = await Promise.all([
    client.readContract({ ...v, functionName: "riskState" }),
    client.readContract({ ...v, functionName: "currentMandate" }),
    client.readContract({ ...v, functionName: "QUOTE" }),
  ]);
  const quoteToken = getAddress(quote);
  const pools = new Map<Address, Address>(facts.positions.map((p) => [getAddress(p.asset), getAddress(p.pool)]));
  // independent of each other: read together
  const [positionState, s, pairs, spread, entries] = await Promise.all([
    Promise.all(
      facts.positions.map((p) => client.readContract({ ...v, functionName: "positions", args: [getAddress(p.asset)] })),
    ),
    scan(client, getAddress(vault), head, quoteToken, pools),
    Promise.all(
      facts.positions.map(async (p) => {
        const pool = getAddress(p.pool);
        const [slot0, fee] = await Promise.all([
          client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0", blockNumber: head }),
          client.readContract({ address: pool, abi: POOL_ABI, functionName: "fee", blockNumber: head }),
        ]);
        return { symbol: p.symbol, asset: getAddress(p.asset), fee, slot0 };
      }),
    ),
    readSpread(evidenceDir()),
    (async () => {
      const src = recordFromEnv();
      return src === null ? undefined : await readRecord(src).catch(() => null);
    })(),
  ]);
  const [samples, closes] = await Promise.all([
    valuesAt(client, getAddress(vault), s, head),
    readPositions(
      client,
      { chainId: facts.chainId, vault: getAddress(vault), mandate: mandate as unknown as Mandate },
      quoteToken,
      pairs,
      head,
    ),
  ]);
  const perf = performance(samples, s.flows);
  const [, , , , lastTradeAt, dayStartNav, hwmNav, lossDay, , stepUntil] = risk;
  const now = facts.blockTime;
  const values = card.positions.map((p) => ({
    symbol: p.symbol,
    value: BigInt(p.atPool.value),
    reentryAfter: Number(positionState[card.positions.indexOf(p)]?.[4] ?? 0n),
  }));
  const riskInput = {
    now,
    nav: facts.navAtTwap,
    mandate: mandate as unknown as Mandate,
    day: facts.risk.day,
    dayTrades: facts.risk.dayTrades,
    dayStartNav,
    hwmNav,
    lossDay: Number(lossDay),
    ladderStep: facts.risk.ladderStep,
    ladderUntil: Number(stepUntil),
    lastTradeAt: Number(lastTradeAt),
    paused: facts.paused,
    entriesPaused: facts.entriesPaused,
    entriesPausedReason: facts.roles.entriesPausedReason,
    deadMan: deadMan(facts),
    positions: values,
  };
  const positionsAge = Object.fromEntries(
    facts.positions.map((p, i) => [p.symbol, Number(positionState[i]?.[3] ?? 0n)]),
  );
  const hskRow = spread.view?.rows.find((r) => r.world === "HSK");
  const decisions = entries === undefined || entries === null || !entries.ok ? null : deskDecisions(entries.entries);
  const createdAt = await timeOf(client, s, s.from);
  return {
    block: head,
    card,
    mandate: mandate as unknown as Mandate,
    perf,
    costs: { tradingCost: s.tradingCost, trades: s.trades, gasWei: s.gasWei, txs: s.txs },
    hskUsd:
      hskRow === undefined || spread.view === null ? null : { mid: String(hskRow.world_mid), atMs: spread.view.atMs },
    gauges: gauges(riskInput),
    protections: protections(riskInput),
    closes,
    positionsAge,
    spread,
    decisions,
    counts: decisions === null ? null : countDecisions(decisions),
    recordWhy:
      entries === undefined
        ? "the agent's signed record is not available here"
        : entries === null || (!entries.ok && entries.why !== "another-vault")
          ? "the signed record could not be read or did not verify"
          : !entries.ok
            ? `the record served here is another vault's: ${entries.detail}`
            : null,
    createdAt,
    pools: Object.fromEntries(
      facts.positions.map((p) => [p.pool.toLowerCase(), { symbol: p.symbol, decimals: p.assetDecimals }]),
    ),
  };
}
