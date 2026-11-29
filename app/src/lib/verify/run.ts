/**
 * Verification in the browser (PRD V5): the record's chain of hashes and every signature recomputed with Web Crypto
 * (`@daruma/verify`), and the decision book's anchors read from an RPC the visitor chose and checked against it, with
 * the book's own `anchorCount` and `lastRoot` at the same block so a short or wrong event list cannot pass. Nothing
 * here asks Daruma's server for anything: the record is text the visitor already holds.
 */
import { decodeEventLog, decodeFunctionResult, encodeEventTopics, encodeFunctionData, type Address } from "viem";
import { decisionBookAbi } from "@daruma/abi";
import { verifyAll, type Anchored } from "@daruma/verify";
import type { Call, PacedRpc } from "./rpc";

/** The most blocks one `eth_getLogs` may span on the public RPCs (HSK_FACTS P4). */
export const LOG_CHUNK = 5_000n;

export interface Target {
  readonly chainId: number;
  readonly book: Address;
  /** The vault's first block: the book's anchors come after it. A later start cannot pass the count check. */
  readonly fromBlock: bigint;
  /** The record's published signing key, when the site publishes one. */
  readonly key?: string;
}

export interface Outcome {
  readonly ok: boolean;
  readonly count: number;
  readonly head: string;
  readonly brokenAt: number | null;
  readonly problems: readonly string[];
  readonly anchorProblems: readonly string[];
  readonly anchors: number;
  readonly lastRoot: string;
  readonly block: bigint;
  /** The key the genesis entry publishes, which every entry was checked against. */
  readonly signedBy: string | null;
  readonly requests: number;
  readonly waits: number;
}

const hex = (n: bigint): string => `0x${n.toString(16)}`;

/** The chain id, the head, and the book's anchor count and last root, in one batch at one block. */
async function bookState(rpc: PacedRpc, t: Target): Promise<{ block: bigint; anchorCount: number; lastRoot: string }> {
  const [chainId, head] = (await rpc.all([
    { method: "eth_chainId", params: [] },
    { method: "eth_blockNumber", params: [] },
  ])) as [string, string];
  if (Number(BigInt(chainId)) !== t.chainId)
    throw new Error(`the RPC serves chain ${Number(BigInt(chainId))}, not chain ${t.chainId}`);
  const block = BigInt(head);
  const call = (functionName: "anchorCount" | "lastRoot"): Call => ({
    method: "eth_call",
    params: [{ to: t.book, data: encodeFunctionData({ abi: decisionBookAbi, functionName }) }, hex(block)],
  });
  const [count, root] = (await rpc.all([call("anchorCount"), call("lastRoot")])) as [`0x${string}`, `0x${string}`];
  return {
    block,
    anchorCount: Number(decodeFunctionResult({ abi: decisionBookAbi, functionName: "anchorCount", data: count })),
    lastRoot: decodeFunctionResult({ abi: decisionBookAbi, functionName: "lastRoot", data: root }),
  };
}

/** Every `Anchored` event of the book from `fromBlock` to `block`, in chunks the RPC accepts, sent as batches. */
async function anchors(rpc: PacedRpc, t: Target, block: bigint): Promise<Anchored[]> {
  const topic = encodeEventTopics({ abi: decisionBookAbi, eventName: "Anchored" })[0];
  const calls: Call[] = [];
  for (let from = t.fromBlock; from <= block; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n > block ? block : from + LOG_CHUNK - 1n;
    calls.push({
      method: "eth_getLogs",
      params: [{ address: t.book, topics: [topic], fromBlock: hex(from), toBlock: hex(to) }],
    });
  }
  const pages = (await rpc.all(calls)) as { data: `0x${string}`; topics: [`0x${string}`, ...`0x${string}`[]] }[][];
  return pages.flat().map((l) => {
    const e = decodeEventLog({ abi: decisionBookAbi, data: l.data, topics: l.topics, eventName: "Anchored" });
    const a = e.args as { index: bigint; root: string; fromRecord: bigint; toRecord: bigint; prevRoot: string };
    return {
      index: Number(a.index),
      root: a.root,
      fromRecord: Number(a.fromRecord),
      toRecord: Number(a.toRecord),
      prevRoot: a.prevRoot,
    };
  });
}

/** What the record's first entry publishes: the key every entry is signed with, and the book it belongs to. */
export function genesis(text: string): { readonly key: string | null; readonly book: string | null } {
  const first = text.split("\n").find((l) => l.trim().length > 0);
  if (first === undefined) return { key: null, book: null };
  try {
    const e = JSON.parse(first) as { kind?: string; body?: { publicKey?: unknown; book?: unknown } };
    if (e.kind !== "genesis") return { key: null, book: null };
    return {
      key: typeof e.body?.publicKey === "string" ? e.body.publicKey : null,
      book: typeof e.body?.book === "string" ? e.body.book : null,
    };
  } catch {
    return { key: null, book: null };
  }
}

export async function verifyInBrowser(text: string, t: Target, rpc: PacedRpc): Promise<Outcome> {
  const state = await bookState(rpc, t);
  const anchored = await anchors(rpc, t, state.block);
  const v = await verifyAll(text, anchored, { anchorCount: state.anchorCount, lastRoot: state.lastRoot }, t.key);
  const g = genesis(text);
  // a record of another vault's book, checked against this one's anchors, must not pass
  const wrongBook =
    g.book !== null && g.book.toLowerCase() !== t.book.toLowerCase()
      ? [`the record belongs to the book ${g.book}, not to ${t.book}`]
      : [];
  return {
    ok: v.ok && wrongBook.length === 0,
    count: v.count,
    head: v.head,
    brokenAt: v.brokenAt,
    problems: v.problems,
    anchorProblems: [...wrongBook, ...v.anchorProblems],
    anchors: anchored.length,
    lastRoot: state.lastRoot,
    block: state.block,
    signedBy: g.key,
    requests: rpc.progress.requests,
    waits: rpc.progress.waits,
  };
}

/** Where a changed byte lands: the record's line (entry number) and the column, both counted from one. */
export function locate(text: string, at: number): { readonly entry: number; readonly column: number } {
  const before = text.slice(0, at);
  const line = before.split("\n").length;
  return { entry: line - 1, column: at - before.lastIndexOf("\n") };
}

/** A byte inside an entry's body to change: past the line's start, so the entry still parses and the hash is what breaks. */
export function tamperPoint(text: string, seed: number): number {
  const lines = text.split("\n");
  const usable = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.includes('"body"'));
  const pick = usable[Math.abs(seed) % Math.max(1, usable.length)];
  if (pick === undefined) return 0;
  const start = lines.slice(0, pick.i).reduce((n, l) => n + l.length + 1, 0);
  const digit = pick.l.search(/\d/);
  return start + (digit >= 0 ? digit : Math.floor(pick.l.length / 2));
}
