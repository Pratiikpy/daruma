/**
 * The proof screen's record (Z1; PRD V2', V9, V4', V10, V11): the decision book and the vault read at one block, and the
 * book's own events for each decision's transactions and its revealed sentence. Shared per head block like every
 * screen's reader, with the last good reading kept for a moment the RPC refuses.
 */
import "server-only";
import { erc20Abi, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { decisionBookAbi, mandateVaultAbi } from "@daruma/abi";
import { birthBlock } from "./birth";
import { cachedReader, type Reading } from "./cached";

/** The most blocks one `eth_getLogs` may span on both public RPCs (`server/activity.ts`). */
const LOG_CHUNK = 5_000n;
/** The newest decisions the screen lists; the tiles count all of them. */
export const SHOWN = 50;

export type Status = "committed" | "revealed" | "settled" | "unrevealed";
const STATUS: readonly (Status | null)[] = [null, "committed", "revealed", "settled", "unrevealed"];

export interface NoteFacts {
  readonly pool: Address;
  readonly above: boolean;
  readonly levelTick: number;
  readonly probBps: number;
  readonly horizon: number;
  readonly trade: boolean;
}

export interface DecisionFacts {
  readonly id: number;
  readonly status: Status;
  readonly commitBlock: bigint;
  readonly committedAt: number;
  readonly consumed: boolean;
  readonly note: NoteFacts | null;
  /** The sentence the agent revealed with the note, as written. */
  readonly text: string | null;
  readonly commitTick: number;
  readonly settled: {
    readonly poolOutcome: boolean;
    readonly poolTick: number;
    readonly refOutcome: boolean;
    readonly refTick: number;
    readonly refFresh: boolean;
    readonly late: boolean;
    readonly squaredErrorBps2: number;
    readonly settler: Address | null;
  } | null;
  readonly tx: {
    readonly commit: Hex | null;
    readonly reveal: Hex | null;
    readonly swap: Hex | null;
    readonly settle: Hex | null;
  };
  readonly swapBlock: bigint | null;
}

export interface PoolInfo {
  readonly asset: Address;
  readonly symbol: string;
  readonly decimals: number;
  readonly assetIsToken0: boolean;
}

export interface ProofFacts {
  readonly block: bigint;
  readonly blockTime: number;
  readonly chainId: number;
  readonly vault: Address;
  readonly book: Address;
  /** The vault's first block: the book's events are read from here. */
  readonly fromBlock: bigint;
  readonly count: number;
  readonly settledTotal: number;
  readonly brierBps: number;
  readonly covered: number;
  readonly sizeTierBps: number;
  readonly coldStartCount: number;
  readonly coldStartTierBps: number;
  readonly tierBrierBps: readonly number[];
  readonly tierSizeBps: readonly number[];
  readonly maxTradeQuote: bigint;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  readonly lastHeartbeat: number;
  readonly heartbeatTimeout: number;
  /** The oldest decision not yet settled, or null when every one is. */
  readonly oldestOpen: { readonly id: number; readonly committedAt: number } | null;
  readonly anchors: number;
  readonly decisions: readonly DecisionFacts[];
  readonly pools: Readonly<Record<string, PoolInfo>>;
  /** Trades and refusals among the revealed decisions (an unrevealed one says neither). */
  readonly trades: number;
  readonly refusals: number;
}

interface Events {
  commit: Hex | null;
  reveal: Hex | null;
  text: string | null;
  swap: Hex | null;
  swapBlock: bigint | null;
  settle: Hex | null;
  settler: Address | null;
}

/** One `Anchored` event: the record's entries `fromRecord` to `toRecord` under `root`. */
export interface AnchorFacts {
  readonly index: number;
  readonly root: Hex;
  readonly fromRecord: number;
  readonly toRecord: number;
  readonly tx: Hex;
}

interface Scan {
  from: bigint;
  to: bigint;
  readonly byId: Map<number, Events>;
  readonly anchors: AnchorFacts[];
}

const scans: Map<string, Scan> = ((globalThis as unknown as { __darumaProof?: Map<string, Scan> }).__darumaProof ??=
  new Map());

const blank = (): Events => ({
  commit: null,
  reveal: null,
  text: null,
  swap: null,
  swapBlock: null,
  settle: null,
  settler: null,
});

/** The book's and the vault's events from the vault's birth, extended from where the last scan stopped. */
async function scanEvents(client: PublicClient, vault: Address, book: Address, head: bigint): Promise<Scan> {
  const key = `${await client.getChainId()}:${vault}`;
  let s = scans.get(key);
  if (s === undefined) {
    const from = await birthBlock(client, vault, head);
    s = { from, to: from - 1n, byId: new Map(), anchors: [] };
    scans.set(key, s);
  }
  for (let start = s.to + 1n; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > head ? head : start + LOG_CHUNK - 1n;
    const range = { fromBlock: start, toBlock: end } as const;
    const [bl, vl] = await Promise.all([
      client.getContractEvents({ address: book, abi: decisionBookAbi, ...range }),
      client.getContractEvents({ address: vault, abi: mandateVaultAbi, eventName: "Traded", ...range }),
    ]);
    for (const l of [...bl, ...vl]) {
      const a = l.args as Record<string, unknown>;
      if (l.eventName === "Anchored" && l.transactionHash !== null) {
        s.anchors.push({
          index: Number(a.index as bigint),
          root: a.root as Hex,
          fromRecord: Number(a.fromRecord as bigint),
          toRecord: Number(a.toRecord as bigint),
          tx: l.transactionHash,
        });
        continue;
      }
      const raw = a.id ?? a.decisionId;
      if (raw === undefined || l.transactionHash === null) continue;
      const id = Number(raw as bigint);
      const e = s.byId.get(id) ?? blank();
      if (l.eventName === "Committed") e.commit = l.transactionHash;
      else if (l.eventName === "Revealed") {
        e.reveal = l.transactionHash;
        e.text = typeof a.text === "string" ? a.text : null;
      } else if (l.eventName === "Settled" || l.eventName === "SettledUnrevealed") {
        e.settle = l.transactionHash;
        e.settler = typeof a.settler === "string" ? getAddress(a.settler) : null;
      } else if (l.eventName === "Traded") {
        e.swap = l.transactionHash;
        e.swapBlock = l.blockNumber;
      }
      s.byId.set(id, e);
    }
    s.to = end;
  }
  return s;
}

export async function readProofFacts(client: PublicClient, vaultIn: Address): Promise<ProofFacts> {
  const vault = getAddress(vaultIn);
  const head = await client.getBlockNumber();
  const at = { blockNumber: head } as const;
  const v = { address: vault, abi: mandateVaultAbi, ...at } as const;
  const [bookRaw, quoteRaw, mandate, risk, block, chainId] = await Promise.all([
    client.readContract({ ...v, functionName: "BOOK" }),
    client.readContract({ ...v, functionName: "QUOTE" }),
    client.readContract({ ...v, functionName: "currentMandate" }),
    client.readContract({ ...v, functionName: "riskState" }),
    client.getBlock(at),
    client.getChainId(),
  ]);
  const book = getAddress(bookRaw);
  const quote = getAddress(quoteRaw);
  const b = { address: book, abi: decisionBookAbi, ...at } as const;
  const [count, calibration, tier, coldCount, coldTier, oldest, anchors, t0, t1, t2, s0, s1, s2, qSym, qDec] =
    await Promise.all([
      client.readContract({ ...b, functionName: "count" }),
      client.readContract({ ...b, functionName: "calibration" }),
      client.readContract({ ...b, functionName: "sizeTierBps" }),
      client.readContract({ ...b, functionName: "coldStartCount" }),
      client.readContract({ ...b, functionName: "coldStartTierBps" }),
      client.readContract({ ...b, functionName: "oldestOpen" }),
      client.readContract({ ...b, functionName: "anchorCount" }),
      client.readContract({ ...b, functionName: "tierBrierBps", args: [0n] }),
      client.readContract({ ...b, functionName: "tierBrierBps", args: [1n] }),
      client.readContract({ ...b, functionName: "tierBrierBps", args: [2n] }),
      client.readContract({ ...b, functionName: "tierSizeBps", args: [0n] }),
      client.readContract({ ...b, functionName: "tierSizeBps", args: [1n] }),
      client.readContract({ ...b, functionName: "tierSizeBps", args: [2n] }),
      client.readContract({ address: quote, abi: erc20Abi, functionName: "symbol", ...at }),
      client.readContract({ address: quote, abi: erc20Abi, functionName: "decimals", ...at }),
    ]);
  const n = Number(count);
  const ids = Array.from({ length: Math.min(n, SHOWN) }, (_, i) => n - 1 - i);
  const [raws, events] = await Promise.all([
    Promise.all(ids.map((id) => readDecisionRaw(client, book, id, head))),
    scanEvents(client, vault, book, head),
  ]);
  const decisions = raws.map((d, i) => toDecision(ids[i] as number, d, events));
  const pools: Record<string, PoolInfo> = {};
  for (const pool of new Set(decisions.flatMap((d) => (d.note === null ? [] : [d.note.pool]))))
    pools[pool] = await poolInfo(client, vault, pool, head);
  const [oldestId, oldestAt] = oldest;
  return {
    block: head,
    blockTime: Number(block.timestamp),
    chainId,
    vault,
    book,
    fromBlock: events.from,
    count: n,
    settledTotal: Number(calibration[2]),
    brierBps: Number(calibration[0]),
    covered: Number(calibration[1]),
    sizeTierBps: Number(tier),
    coldStartCount: Number(coldCount),
    coldStartTierBps: Number(coldTier),
    tierBrierBps: [Number(t0), Number(t1), Number(t2)],
    tierSizeBps: [Number(s0), Number(s1), Number(s2)],
    maxTradeQuote: mandate.maxTradeQuote,
    quoteSymbol: qSym,
    quoteDecimals: qDec,
    lastHeartbeat: Number(risk[10]),
    heartbeatTimeout: Number(mandate.heartbeatTimeout),
    oldestOpen: Number(oldestId) < n ? { id: Number(oldestId), committedAt: Number(oldestAt) } : null,
    anchors: Number(anchors),
    decisions,
    pools,
    trades: decisions.filter((d) => d.note?.trade === true).length,
    refusals: decisions.filter((d) => d.note !== null && !d.note.trade).length,
  };
}

type DecisionRaw = Awaited<ReturnType<typeof readDecisionRaw>>;

function readDecisionRaw(client: PublicClient, book: Address, id: number, head: bigint) {
  return client.readContract({
    address: book,
    abi: decisionBookAbi,
    functionName: "decision",
    args: [BigInt(id)],
    blockNumber: head,
  });
}

/** One decision as the book holds it, with its transactions from the book's and the vault's events. */
function toDecision(id: number, d: DecisionRaw, events: Scan): DecisionFacts {
  const status = STATUS[Number(d.status)] ?? "committed";
  const e = events.byId.get(id) ?? blank();
  const revealed = status === "revealed" || status === "settled";
  return {
    id,
    status,
    commitBlock: d.commitBlock,
    committedAt: Number(d.committedAt),
    consumed: d.consumed,
    note: revealed
      ? {
          pool: getAddress(d.note.pool),
          above: d.note.above,
          levelTick: Number(d.note.levelTick),
          probBps: Number(d.note.probBps),
          horizon: Number(d.note.horizon),
          trade: d.note.trade,
        }
      : null,
    text: e.text,
    commitTick: Number(d.commitTick),
    settled:
      status === "settled" || status === "unrevealed"
        ? {
            poolOutcome: d.poolOutcome,
            poolTick: Number(d.poolTick),
            refOutcome: d.refOutcome,
            refTick: Number(d.refTick),
            refFresh: d.refFresh,
            late: d.late,
            squaredErrorBps2: Number(d.squaredErrorBps2),
            settler: e.settler,
          }
        : null,
    tx: { commit: e.commit, reveal: e.reveal, swap: e.swap, settle: e.settle },
    swapBlock: e.swapBlock,
  };
}

/** A pool the vault lists: its asset, the asset's symbol and decimals, and the token order. */
async function poolInfo(client: PublicClient, vault: Address, pool: Address, head: bigint): Promise<PoolInfo> {
  const at = { blockNumber: head } as const;
  const cfg = await client.readContract({
    address: vault,
    abi: mandateVaultAbi,
    functionName: "pools",
    args: [pool],
    ...at,
  });
  const asset = getAddress(cfg.asset);
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: asset, abi: erc20Abi, functionName: "symbol", ...at }),
    client.readContract({ address: asset, abi: erc20Abi, functionName: "decimals", ...at }),
  ]);
  return { asset, symbol, decimals, assetIsToken0: cfg.assetIsToken0 };
}

export interface OneDecision {
  readonly block: bigint;
  readonly blockTime: number;
  readonly chainId: number;
  readonly vault: Address;
  readonly book: Address;
  readonly count: number;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  readonly decision: DecisionFacts | null;
  readonly pool: PoolInfo | null;
  /** The anchors the book holds; the one covering a record entry is found by its range. */
  readonly anchors: readonly AnchorFacts[];
}

/** One decision by its number, read from the book and the vault at the latest block; null decision when it does not exist. */
export async function readOneDecision(client: PublicClient, vaultIn: Address, id: number): Promise<OneDecision> {
  const vault = getAddress(vaultIn);
  const head = await client.getBlockNumber();
  const at = { blockNumber: head } as const;
  const v = { address: vault, abi: mandateVaultAbi, ...at } as const;
  const [bookRaw, quoteRaw, block, chainId] = await Promise.all([
    client.readContract({ ...v, functionName: "BOOK" }),
    client.readContract({ ...v, functionName: "QUOTE" }),
    client.getBlock(at),
    client.getChainId(),
  ]);
  const book = getAddress(bookRaw);
  const quote = getAddress(quoteRaw);
  const [count, qSym, qDec, events] = await Promise.all([
    client.readContract({ address: book, abi: decisionBookAbi, functionName: "count", ...at }),
    client.readContract({ address: quote, abi: erc20Abi, functionName: "symbol", ...at }),
    client.readContract({ address: quote, abi: erc20Abi, functionName: "decimals", ...at }),
    scanEvents(client, vault, book, head),
  ]);
  const exists = Number.isInteger(id) && id >= 0 && id < Number(count);
  const decision = exists ? toDecision(id, await readDecisionRaw(client, book, id, head), events) : null;
  const pool = decision?.note ? await poolInfo(client, vault, decision.note.pool, head) : null;
  return {
    block: head,
    blockTime: Number(block.timestamp),
    chainId,
    vault,
    book,
    count: Number(count),
    quoteSymbol: qSym,
    quoteDecimals: qDec,
    decision,
    pool,
    anchors: [...events.anchors].sort((a, b) => a.index - b.index),
  };
}

export const PROOF_DEADLINE_MS = 12_000;
export const PROOF_DEADLINE_WITH_LAST_MS = 4_000;

const reader = cachedReader("proof", readProofFacts, PROOF_DEADLINE_MS, PROOF_DEADLINE_WITH_LAST_MS);

export type ProofRead = Reading<ProofFacts>;

export function readProof(client: PublicClient, vault: Address, deadlineMs?: number): Promise<ProofRead> {
  return reader.read(client, vault, deadlineMs);
}

export function warmProof(client: PublicClient, vault: Address): void {
  reader.warm(client, vault);
}

/** The decision page waits this long for its reading; past it the page says it is still reading and asks again. */
export const DECISION_DEADLINE_MS = 12_000;

type DecisionRead =
  | { readonly kind: "ok"; readonly one: OneDecision }
  | { readonly kind: "pending" }
  | { readonly kind: "failed" };

const decisionReads: Map<string, Promise<OneDecision>> = ((
  globalThis as unknown as { __darumaDecisionReads?: Map<string, Promise<OneDecision>> }
).__darumaDecisionReads ??= new Map());

/**
 * One decision read within the page's deadline (PRODUCT 9, loading): a slow chain gives "pending", never a page that
 * hangs, and the page asking again joins the read already on its way instead of starting another.
 */
export async function readOneDecisionWithin(
  client: PublicClient,
  vault: Address,
  id: number,
  deadlineMs = DECISION_DEADLINE_MS,
): Promise<DecisionRead> {
  const key = `${vault.toLowerCase()}:${id}`;
  let p = decisionReads.get(key);
  if (p === undefined) {
    p = readOneDecision(client, vault, id).finally(() => decisionReads.delete(key));
    decisionReads.set(key, p);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  try {
    const r = await Promise.race([p, late]);
    return r === "late" ? { kind: "pending" } : { kind: "ok", one: r };
  } catch {
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
  }
}
