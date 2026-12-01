/**
 * One decision in full (PRODUCT 4.5): what the agent's signed record says about it, joined entry by entry as the core
 * writes them (`core/src/daruma_core/ledger/recorder.py`). The decision entry names its ruling; every ruling names the
 * snapshot it judged; an approval names its ruling, and a swap's approval names the decision in its terms; a fill and a
 * settlement name their transaction and their decision. The engine's intents carry each transaction's gas.
 *
 * The entries reach here only after `@daruma/verify` has checked the chain of hashes and every signature.
 */
import { GATES, type Entry, type Verdict } from "./answer/record";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const int = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : null);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};

export interface Snapshot {
  readonly entry: number;
  readonly block: bigint | null;
  readonly spotTick: number | null;
  readonly twapTick: number | null;
  readonly twapWindow: number | null;
  readonly refTick: number | null;
  readonly refFresh: boolean | null;
  readonly refAgeS: number | null;
  readonly liquidity: bigint | null;
  readonly quoteOut: bigint | null;
  readonly impactBps: number | null;
  readonly gasCostQuote: bigint | null;
  readonly simulation: { readonly passed: boolean; readonly stage: string; readonly minOut: bigint | null } | null;
  readonly tokenCertified: boolean | null;
}

export interface Ruling {
  readonly entry: number;
  readonly at: string;
  readonly refused: boolean;
  readonly bindingGate: number | null;
  readonly bindingReason: string;
  readonly amountIn: bigint;
  readonly approvedAmountIn: bigint;
  readonly reason: string;
  readonly verdicts: readonly Verdict[];
  readonly snapshot: Snapshot | null;
}

export interface Sent {
  readonly label: "commit" | "reveal" | "swap" | "settle" | "other";
  readonly tx: string;
  readonly block: bigint | null;
  readonly paidWei: bigint | null;
  readonly final: boolean;
}

export interface Mark {
  /** "1s", "5s", "30s", "300s" or "horizon". */
  readonly at: string;
  readonly afterS: number;
  /** Basis points to two decimals, or null when no reference could be had (`why` says why). */
  readonly bps: string | null;
  readonly why: string;
  readonly lateS: number;
}

export interface DecisionRecord {
  readonly decisionId: number;
  readonly entry: number;
  readonly at: string;
  readonly text: string;
  readonly commitHash: string;
  readonly executionHash: string;
  /** The ruling the decision was committed on, and the one the swap was approved on (often a second, later one). */
  readonly committed: Ruling | null;
  readonly traded: Ruling | null;
  readonly approval: { readonly id: string; readonly deadline: number | null } | null;
  readonly trade: {
    readonly amountIn: bigint;
    readonly minOut: bigint;
    readonly deadline: number;
    readonly buy: boolean;
    readonly pool: string;
  } | null;
  readonly fill: {
    readonly entry: number;
    readonly tx: string;
    readonly amountIn: bigint;
    readonly amountOut: bigint;
    /** Whether the balances, the `Traded` event and the transfers all agree, as the core checks them. */
    readonly agrees: boolean;
  } | null;
  /**
   * The fill marked against the reference at 1, 5, 30 and 300 s and the horizon (E3a): what it was worth a moment
   * later, in basis points of what it gave. `reference` names what it was marked against.
   */
  readonly markouts: {
    readonly entry: number;
    readonly reference: string;
    readonly marks: readonly Mark[];
  } | null;
  readonly settlement: { readonly entry: number; readonly tx: string } | null;
  /** Every transaction the engine sent for it, with its gas. */
  readonly sent: readonly Sent[];
  /** The entries this view drew on, for the record's own references. */
  readonly entries: readonly number[];
}

function verdict(v: Record<string, unknown>): Verdict {
  const status = str(v.status);
  return {
    gate: Number(int(v.gate) ?? 0n),
    name: str(v.name),
    status: (["PASSED", "FIRED", "NOT_EVALUATED", "NOT_APPLICABLE"].includes(status)
      ? status
      : "NOT_EVALUATED") as Verdict["status"],
    ceiling: int(v.ceiling),
    reason: str(v.reason),
    until: int(v.until) === null ? null : Number(int(v.until)),
  };
}

const n = (v: unknown): number | null => {
  const b = int(v);
  return b === null ? null : Number(b);
};

function snapshot(e: Entry | undefined): Snapshot | null {
  if (e === undefined || e.kind !== "snapshot") return null;
  const f = obj(e.body.facts);
  const pool = obj(f.pool);
  const quote = obj(f.quote);
  const sim = f.simulation === null || f.simulation === undefined ? null : obj(f.simulation);
  return {
    entry: Number(e.seq),
    block: int(f.block_number),
    spotTick: n(pool.spot_tick),
    twapTick: n(pool.twap_tick),
    twapWindow: n(pool.twap_window),
    refTick: n(pool.ref_tick),
    refFresh: typeof pool.ref_fresh === "boolean" ? pool.ref_fresh : null,
    refAgeS: n(pool.ref_age_s),
    liquidity: int(pool.liquidity),
    quoteOut: int(quote.amount_out),
    impactBps: n(quote.impact_bps),
    gasCostQuote: int(quote.gas_cost_quote),
    simulation:
      sim === null ? null : { passed: sim.passed === true, stage: str(sim.stage), minOut: int(sim.vault_min_out) },
    tokenCertified: typeof pool.token_certified === "boolean" ? pool.token_certified : null,
  };
}

function ruling(e: Entry | undefined, bySeq: ReadonlyMap<number, Entry>): Ruling | null {
  if (e === undefined || e.kind !== "ruling") return null;
  const b = e.body;
  const p = obj(b.proposal);
  return {
    entry: Number(e.seq),
    at: e.at,
    refused: b.refused === true,
    bindingGate: n(b.bindingGate),
    bindingReason: str(b.bindingReason),
    amountIn: int(p.amount_in) ?? 0n,
    approvedAmountIn: int(b.approvedAmountIn) ?? 0n,
    reason: str(p.reason),
    verdicts: Array.isArray(b.verdicts) ? (b.verdicts as Record<string, unknown>[]).map(verdict) : [],
    snapshot: snapshot(bySeq.get(n(b.snapshot) ?? -1)),
  };
}

/** This decision's transactions as the chain shows them (the book's and the vault's events): the join's keys. */
export interface ChainTx {
  readonly commit: string | null;
  readonly reveal: string | null;
  readonly swap: string | null;
  readonly settle: string | null;
}

/**
 * The decision `id` as the record holds it, or null when the record has no decision of that number. The chain's own
 * transaction hashes pick the fill and name each transaction sent, so a record of many decisions cannot lend this one
 * another's.
 */
export function assemble(id: number, entries: readonly Entry[], chain: ChainTx): DecisionRecord | null {
  const bySeq = new Map(entries.map((e) => [Number(e.seq), e] as const));
  const d = entries.find((e) => e.kind === "decision" && n(e.body.decisionId) === id);
  if (d === undefined) return null;
  const committed = ruling(bySeq.get(n(d.body.ruling) ?? -1), bySeq);
  const swapApproval = entries.find(
    (e) =>
      e.kind === "approval" && obj(e.body.terms).kind === "swap" && n(obj(obj(e.body.terms).trade).decisionId) === id,
  );
  const traded = swapApproval === undefined ? null : ruling(bySeq.get(n(swapApproval.body.ruling) ?? -1), bySeq);
  const commitApproval = entries.find((e) => e.kind === "approval" && n(e.body.ruling) === committed?.entry);
  const t = swapApproval === undefined ? null : obj(obj(swapApproval.body.terms).trade);
  // the engine's intents: the latest state of each transaction it sent, with its gas
  const byTx = new Map<string, { block: bigint | null; paid: bigint | null; final: boolean }>();
  for (const e of entries) {
    if (e.kind !== "intent") continue;
    const ev = obj(e.body.evidence);
    const tx = str(ev.txHash);
    if (tx === "") continue;
    const prev = byTx.get(tx) ?? { block: null, paid: null, final: false };
    byTx.set(tx, {
      block: int(ev.block) ?? prev.block,
      paid: int(ev.paidWei) ?? prev.paid,
      final: prev.final || str(e.body.state) === "FINAL",
    });
  }
  const same = (a: string | null, b: string): boolean => a !== null && a.toLowerCase() === b.toLowerCase();
  const fillEntry =
    chain.swap === null ? undefined : entries.find((e) => e.kind === "fill" && same(chain.swap, str(e.body.txHash)));
  const swapTx = fillEntry === undefined ? null : str(fillEntry.body.txHash);
  // the markouts of this fill and no other: the entry names the fill it marks
  const markEntry =
    fillEntry === undefined
      ? undefined
      : entries.find((e) => e.kind === "markout" && n(e.body.fill) === Number(fillEntry.seq));
  const settle = entries.find((e) => e.kind === "settlement" && n(e.body.decisionId) === id);
  const fillBelongs = fillEntry !== undefined && swapTx !== null && swapTx !== "";
  const sources = fillEntry === undefined ? {} : obj(fillEntry.body.sources);
  const ways = ["balances", "traded", "transfers"].map((k) => obj(sources[k]));
  const agrees =
    fillEntry !== undefined &&
    ways.every(
      (w) => str(w.amountIn) === str(fillEntry.body.amountIn) && str(w.amountOut) === str(fillEntry.body.amountOut),
    );
  const sent: Sent[] = [...byTx.entries()].map(([tx, s]) => ({
    label: same(chain.commit, tx)
      ? "commit"
      : same(chain.reveal, tx)
        ? "reveal"
        : same(chain.swap, tx)
          ? "swap"
          : same(chain.settle, tx)
            ? "settle"
            : "other",
    tx,
    block: s.block,
    paidWei: s.paid,
    final: s.final,
  }));
  return {
    decisionId: id,
    entry: Number(d.seq),
    at: d.at,
    text: str(d.body.text),
    commitHash: str(d.body.commitHash),
    executionHash: str(d.body.executionHash),
    committed,
    traded,
    approval:
      commitApproval === undefined
        ? null
        : { id: str(commitApproval.body.approvalId), deadline: n(commitApproval.body.deadlineUnix) },
    trade:
      t === null
        ? null
        : {
            amountIn: int(t.amountIn) ?? 0n,
            minOut: int(t.minOut) ?? 0n,
            deadline: n(t.deadline) ?? 0,
            buy: t.buy === true,
            pool: str(t.pool),
          },
    fill:
      fillBelongs && fillEntry !== undefined
        ? {
            entry: Number(fillEntry.seq),
            tx: swapTx ?? "",
            amountIn: int(fillEntry.body.amountIn) ?? 0n,
            amountOut: int(fillEntry.body.amountOut) ?? 0n,
            agrees,
          }
        : null,
    markouts:
      markEntry === undefined || !fillBelongs
        ? null
        : {
            entry: Number(markEntry.seq),
            reference: str(markEntry.body.reference),
            marks: (Array.isArray(markEntry.body.marks) ? markEntry.body.marks : []).map((raw) => {
              const m = obj(raw);
              return {
                at: str(m.at),
                afterS: n(m.afterS) ?? 0,
                bps: m.bps === null || m.bps === undefined ? null : str(m.bps),
                why: str(m.why),
                lateS: n(m.lateS) ?? 0,
              };
            }),
          },
    settlement: settle === undefined ? null : { entry: Number(settle.seq), tx: str(settle.body.txHash) },
    sent,
    entries: [
      Number(d.seq),
      ...[committed, traded].flatMap((r) => (r === null ? [] : [r.entry, ...(r.snapshot ? [r.snapshot.entry] : [])])),
      ...(fillEntry === undefined ? [] : [Number(fillEntry.seq)]),
      ...(markEntry === undefined ? [] : [Number(markEntry.seq)]),
      ...(settle === undefined ? [] : [Number(settle.seq)]),
    ].sort((a, b) => a - b),
  };
}

export { GATES };
