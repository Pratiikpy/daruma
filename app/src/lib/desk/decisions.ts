/**
 * The desk's decisions feed and its count (PRODUCT 4.4 items 1 and 6), read from the signed record the core writes
 * (`core/src/daruma_core/ledger/recorder.py`). A cycle starts at each `snapshot` (the facts the kernel ruled on) and
 * runs to the next one; its verdict is what the record says happened in it:
 *
 * - `skipped`: the safety check did not certify the data (`safety`, `certified: false`), so nothing was ruled on;
 * - `refused`: the kernel's ruling refused the proposal, at a named gate;
 * - `traded`: the ruling approved it and the trade was confirmed (`fill`, `CONFIRMED`);
 * - `sending`: approved, its transaction still on its way (the latest `intent` state);
 * - `held`: the cycle ended with no proposal to rule on.
 *
 * Nothing is inferred beyond the entries; a cycle the record does not finish is shown as what it is so far.
 */
import type { Entry } from "../answer/record";

export type DeskVerdict = "traded" | "held" | "refused" | "skipped" | "sending" | "failed";

export interface DeskDecision {
  /** The snapshot entry that opened the cycle. */
  readonly entry: number;
  readonly at: string;
  readonly verdict: DeskVerdict;
  readonly pool: string | null;
  readonly buy: boolean | null;
  readonly amountIn: bigint | null;
  readonly amountOut: bigint | null;
  /** The gate that refused, when refused. */
  readonly gate: number | null;
  /** One line of why, as the record words it. */
  readonly why: string;
  /** The transaction's latest state while it is on its way, or its hash once it landed. */
  readonly txState: string | null;
  readonly txHash: string | null;
  readonly decisionId: number | null;
}

export interface DecisionCounts {
  readonly total: number;
  readonly traded: number;
  readonly held: number;
  readonly refused: number;
  readonly skipped: number;
  /** On their way or failed: counted in the total, not in the four words. */
  readonly other: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const int = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : null);

/** The record's cycles, newest first. */
export function deskDecisions(entries: readonly Entry[]): DeskDecision[] {
  const cycles: Entry[][] = [];
  for (const e of entries) {
    if (e.kind === "snapshot") cycles.push([e]);
    else if (cycles.length > 0) cycles[cycles.length - 1]?.push(e);
  }
  return cycles.map(verdictOf).reverse();
}

function verdictOf(c: readonly Entry[]): DeskDecision {
  const open = c[0] as Entry;
  const base = {
    entry: Number(open.seq),
    at: open.at,
    pool: null,
    buy: null,
    amountIn: null,
    amountOut: null,
    gate: null,
    txState: null,
    txHash: null,
    decisionId: null,
  };
  const safety = c.find((e) => e.kind === "safety");
  if (safety !== undefined && safety.body.certified === false) {
    return { ...base, verdict: "skipped", why: str(safety.body.why) || "the data was not certified" };
  }
  const ruling = c.find((e) => e.kind === "ruling");
  if (ruling === undefined) return { ...base, verdict: "held", why: "no proposal to rule on" };
  const p = (ruling.body.proposal ?? {}) as Record<string, unknown>;
  const withProposal = {
    ...base,
    pool: str(p.pool) || null,
    buy: typeof p.buy === "boolean" ? p.buy : null,
    amountIn: int(p.amount_in),
  };
  if (ruling.body.refused === true) {
    const g = int(ruling.body.bindingGate);
    return {
      ...withProposal,
      verdict: "refused",
      gate: g === null ? null : Number(g),
      why: str(ruling.body.bindingReason) || str(p.reason),
    };
  }
  const decision = c.find((e) => e.kind === "decision");
  const decisionId = decision === undefined ? null : Number(int(decision.body.decisionId) ?? -1n);
  const fill = [...c].reverse().find((e) => e.kind === "fill");
  if (fill !== undefined) {
    const ok = str(fill.body.verdict) === "CONFIRMED";
    return {
      ...withProposal,
      verdict: ok ? "traded" : "failed",
      amountIn: int(fill.body.amountIn) ?? withProposal.amountIn,
      amountOut: int(fill.body.amountOut),
      why: str(decision?.body.text) || str(p.reason),
      txState: str(fill.body.verdict),
      txHash: str(fill.body.txHash) || null,
      decisionId,
    };
  }
  const intent = [...c].reverse().find((e) => e.kind === "intent");
  return {
    ...withProposal,
    verdict: "sending",
    why: str(decision?.body.text) || str(p.reason),
    txState: intent === undefined ? "approved" : str(intent.body.state),
    decisionId,
  };
}

export function countDecisions(d: readonly DeskDecision[]): DecisionCounts {
  const n = (v: DeskVerdict) => d.filter((x) => x.verdict === v).length;
  const traded = n("traded");
  const held = n("held");
  const refused = n("refused");
  const skipped = n("skipped");
  return { total: d.length, traded, held, refused, skipped, other: d.length - traded - held - refused - skipped };
}
