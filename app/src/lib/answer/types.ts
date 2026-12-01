/**
 * An answer in the chat (PRD C3): lines, each with the source it came from, and a receipt that names every source read
 * for the turn and at which block. The tags are ARGUS's provenance labels (`lui/provenance.py`), narrowed to what
 * Daruma has: the chain read live, a figure computed from it, the signed record, a fixed rule of the product, and
 * something the turn could not read.
 */
import type { Bilingual } from "../controls/proposal";
import type { Chart } from "./chart";
import type { Known } from "./numbers";

export type Tag =
  /** Read from HSK Chain at this block. */
  | { readonly kind: "live"; readonly block: bigint }
  /** Computed by the app from values read this turn; `from` names the receipt sources it used. */
  | { readonly kind: "computed"; readonly from: readonly string[] }
  /** From the agent's signed record, at this entry. */
  | { readonly kind: "record"; readonly entry: number }
  /** A fixed rule of the product or the vault, not a reading. */
  | { readonly kind: "rule" }
  /** What could not be read this turn, said as such. */
  | { readonly kind: "missing" };

export interface Line {
  readonly text: Bilingual;
  readonly tag: Tag;
}

export interface Source {
  readonly id: string;
  readonly what: Bilingual;
  readonly block?: bigint;
}

/** A trade the chain shows: confirmed by its event. */
export interface Fill {
  readonly kind: "buy" | "sell" | "stop" | "ownerExit";
  /** The decision a trade executed (`Traded.decisionId`); exits carry none. */
  readonly decisionId?: bigint;
  readonly symbol: string;
  /** Quote-token base units paid or received. */
  readonly quote: bigint;
  /** Asset base units bought or sold. */
  readonly asset: bigint;
  readonly assetDecimals: number;
  readonly block: bigint;
  readonly tx: `0x${string}`;
}

/** A trade the agent wanted and was refused, by its own kernel (in the record) or by the vault. */
export interface Refusal {
  /** The kernel's own words for the gate that refused it. */
  readonly reason: string;
  /** That gate's number. */
  readonly gate?: number;
  readonly entry?: number;
  readonly block?: bigint;
}

/** What happened in the window the turn looked at: the facts a reply about activity must not contradict or omit. */
export interface Activity {
  readonly fills: readonly Fill[];
  readonly refusals: readonly Refusal[];
  /** Sent and not yet known to have landed. */
  readonly pending: number;
  /** Whether the gateway's journal could be asked; without it a sent trade cannot be known. */
  readonly pendingRead: boolean;
  /** The window read, for the reply to say. */
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  /** Whether the signed record was available to read; without it refusals cannot be known. */
  readonly recordRead: boolean;
}

export type AnswerKind =
  | "why"
  | "chart"
  | "positions"
  | "pnl"
  | "limits"
  | "market"
  | "status"
  | "activity"
  | "help"
  | "setting"
  /** An order to buy or sell at a price limit: answered with a rule card the owner signs. */
  | "rule"
  | "unknown";

export interface Answer {
  readonly kind: AnswerKind;
  readonly lines: readonly Line[];
  readonly receipt: readonly Source[];
  /** Every value the turn's tools produced: what a figure in the reply may be grounded in. */
  readonly known: readonly Known[];
  readonly activity: Activity | null;
  /** A chart drawn by the app from readings at past blocks, when one was asked for. */
  readonly chart?: Chart | null;
}
