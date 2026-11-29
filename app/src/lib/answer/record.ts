/**
 * The agent's signed record, read for the conversation (PRD C7): its rulings with every gate's verdict, its decisions,
 * the engine's states, the fills and the settlements. The entries reach here only after `@daruma/verify` has checked
 * the chain of hashes and every signature against the published key, so what this reads is what the agent wrote.
 *
 * The record keeps the kernel's types as the core writes them (`core/src/daruma_core/hashing.py`): field names in snake
 * case inside a proposal or a verdict, and every integer as a decimal string.
 */
import type { Bilingual } from "../controls/proposal";

export interface Entry {
  readonly seq: string;
  readonly kind: string;
  readonly at: string;
  readonly body: Record<string, unknown>;
}

export interface Verdict {
  readonly gate: number;
  readonly name: string;
  readonly status: "PASSED" | "FIRED" | "NOT_EVALUATED" | "NOT_APPLICABLE";
  /** The most this gate allows, in the proposal's input units; null when it does not bind at all. */
  readonly ceiling: bigint | null;
  readonly reason: string;
  /** When a refusal ends on its own, unix seconds. */
  readonly until: number | null;
}

export interface RulingView {
  readonly entry: number;
  readonly at: string;
  readonly pool: string;
  readonly buy: boolean;
  readonly amountIn: bigint;
  readonly approvedAmountIn: bigint;
  readonly refused: boolean;
  readonly bindingGate: number | null;
  readonly bindingReason: string;
  readonly reason: string;
  readonly verdicts: readonly Verdict[];
}

export interface DecisionView {
  readonly entry: number;
  readonly at: string;
  readonly decisionId: number;
  readonly ruling: number;
  readonly text: string;
  readonly probBps: number | null;
}

export interface StepView {
  readonly entry: number;
  readonly at: string;
  readonly kind: string;
  readonly state: string | null;
  readonly detail: string;
  /** For an engine state or a fill: the intent it belongs to, so a trace shows each intent once, at its latest. */
  readonly intent: string | null;
}

export interface RecordView {
  readonly rulings: readonly RulingView[];
  readonly decisions: readonly DecisionView[];
  /** Every entry, oldest first, for the trace. */
  readonly steps: readonly StepView[];
}

const int = (v: unknown): bigint | null => (typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : null);
const num = (v: unknown): number | null => {
  const b = int(v);
  return b === null ? null : Number(b);
};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function verdict(v: Record<string, unknown>): Verdict {
  const status = str(v.status);
  return {
    gate: num(v.gate) ?? 0,
    name: str(v.name),
    status: (["PASSED", "FIRED", "NOT_EVALUATED", "NOT_APPLICABLE"].includes(status)
      ? status
      : "NOT_EVALUATED") as Verdict["status"],
    ceiling: int(v.ceiling),
    reason: str(v.reason),
    until: num(v.until),
  };
}

export function readRecord(entries: readonly Entry[]): RecordView {
  const rulings: RulingView[] = [];
  const decisions: DecisionView[] = [];
  const steps: StepView[] = [];
  for (const e of entries) {
    const b = e.body;
    const entry = Number(e.seq);
    if (e.kind === "ruling") {
      const p = (b.proposal ?? {}) as Record<string, unknown>;
      rulings.push({
        entry,
        at: e.at,
        pool: str(p.pool),
        buy: p.buy === true,
        amountIn: int(p.amount_in) ?? 0n,
        approvedAmountIn: int(b.approvedAmountIn) ?? 0n,
        refused: b.refused === true,
        bindingGate: num(b.bindingGate),
        bindingReason: str(b.bindingReason),
        reason: str(p.reason),
        verdicts: Array.isArray(b.verdicts) ? (b.verdicts as Record<string, unknown>[]).map(verdict) : [],
      });
    } else if (e.kind === "decision") {
      const note = (b.note ?? {}) as Record<string, unknown>;
      decisions.push({
        entry,
        at: e.at,
        decisionId: num(b.decisionId) ?? -1,
        ruling: num(b.ruling) ?? -1,
        text: str(b.text),
        probBps: num(note.probBps),
      });
    }
    steps.push({
      entry,
      at: e.at,
      kind: e.kind,
      state: e.kind === "intent" ? str(b.state) : e.kind === "fill" ? str(b.verdict) : null,
      detail: e.kind === "ruling" ? (b.refused === true ? `refused:${str(b.bindingGate)}` : "approved") : "",
      intent: e.kind === "intent" || e.kind === "fill" ? str(b.intentId) || null : null,
    });
  }
  return { rulings, decisions, steps };
}

/** The kernel's gates by number, in both languages (`core/src/daruma_core/kernel/gates.py`). */
export const GATES: Readonly<Record<number, Bilingual>> = {
  1: { en: "halt", ko: "중지" },
  2: { en: "mandate", ko: "한도 유효" },
  3: { en: "freshness", ko: "데이터 신선도" },
  4: { en: "listing", ko: "풀 확인" },
  5: { en: "simulation", ko: "시뮬레이션" },
  6: { en: "size", ko: "크기" },
  7: { en: "prices", ko: "가격" },
  8: { en: "frequency", ko: "빈도" },
  9: { en: "losses", ko: "손실" },
  10: { en: "protections", ko: "보호 규칙" },
  11: { en: "leash", ko: "목줄" },
  12: { en: "edge", ko: "기대 수익" },
  13: { en: "owner", ko: "소유자 승인" },
};
