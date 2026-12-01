/**
 * The history of the limits (PRODUCT 4.6): every mandate version the vault applied, when, by which transaction, and
 * what changed from the version before; and every loosening queued or cancelled. Built from the vault's own events and
 * the mandate read at each event's block, never from a copy the app kept.
 */
import type { Address, Hex } from "viem";
import { FIELDS, looserFields, type Field, type Mandate } from "../controls/mandate";

export interface FieldChange {
  readonly field: Field;
  readonly from: Mandate[Field];
  readonly to: Mandate[Field];
  readonly looser: boolean;
}

export interface Applied {
  readonly kind: "applied";
  readonly version: bigint;
  /**
   * Null for a version the owner set; for the agent narrowing the version in force, its count within that version
   * (`MandateTightened`). A tightening keeps the owner's version number (F7b, M3), so rows are ordered by where they
   * happened on chain, never by version.
   */
  readonly tightening: number | null;
  /** The event's position in its block, so two changes in one block keep their order. */
  readonly logIndex: number;
  /** `MandateApplied`'s hash: the vault's `structHash(m, 0, 0)` of the version applied. */
  readonly hash: Hex;
  readonly block: bigint;
  readonly time: number;
  readonly tx: Hex;
  /** The mandate read at the event's block; null when that read failed (the row then says so). */
  readonly mandate: Mandate | null;
  /** From the version before; null for the first version or when either side could not be read. */
  readonly changes: readonly FieldChange[] | null;
}

export interface Queued {
  readonly kind: "queued";
  readonly version: bigint;
  readonly hash: Hex;
  readonly logIndex: number;
  /** When it may be applied. */
  readonly at: number;
  readonly block: bigint;
  readonly time: number;
  readonly tx: Hex;
}

export interface Cancelled {
  readonly kind: "cancelled";
  readonly by: Address;
  readonly logIndex: number;
  readonly block: bigint;
  readonly time: number;
  readonly tx: Hex;
}

export type HistoryRow = Applied | Queued | Cancelled;

/** What changed from `prev` to `next`, in the vault's field order, with which way each change goes. */
export function diffMandates(prev: Mandate, next: Mandate): FieldChange[] {
  const loose = new Set(looserFields(next, prev));
  return FIELDS.filter((f) => prev[f] !== next[f]).map((f) => ({
    field: f,
    from: prev[f],
    to: next[f],
    looser: loose.has(f),
  }));
}

/** Oldest first by block, then by the event's position in it. */
function chainOrder(a: HistoryRow, b: HistoryRow): number {
  return a.block < b.block ? -1 : a.block > b.block ? 1 : a.logIndex - b.logIndex;
}

/** Rows newest first, each applied mandate (the owner's or the agent's narrowing) compared with the one before it. */
export function buildHistory(rows: readonly HistoryRow[]): HistoryRow[] {
  const applied = rows.filter((r): r is Applied => r.kind === "applied").sort(chainOrder);
  const withDiff = new Map<Applied, Applied>();
  let prev: Applied | null = null;
  for (const cur of applied) {
    const changes = prev?.mandate && cur.mandate ? diffMandates(prev.mandate, cur.mandate) : null;
    withDiff.set(cur, { ...cur, changes });
    prev = cur;
  }
  return rows.map((r) => (r.kind === "applied" ? (withDiff.get(r) ?? r) : r)).sort((a, b) => chainOrder(b, a));
}
