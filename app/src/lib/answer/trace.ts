/**
 * The activity trace (PRD C7, F46): what the agent is doing, step by step, in plain words, each with its state and when.
 * Adapted from nofx's `PlanningActivity` (`harvest/nofx.md`: a human name per step, running, done or failed, with its
 * time). The steps come from the signed record (verified) and the gateway's journal, never from what a model says.
 */
import type { Bilingual } from "../controls/proposal";
import { GATES, type StepView } from "./record";

export type StepState = "done" | "running" | "failed";

export interface TraceStep {
  readonly at: string;
  readonly what: Bilingual;
  readonly state: StepState;
  /** Where the step was read: a record entry, or the gateway's journal. */
  readonly source:
    | { readonly kind: "record"; readonly entry: number }
    | { readonly kind: "gateway"; readonly intent: string };
}

/** An intent as the gateway's journal lists it. */
export interface IntentRowView {
  readonly intent_id: string;
  readonly kind: string;
  readonly state: string;
  /** Milliseconds since 1970, as the journal's clock (`Date.now`) writes them. */
  readonly updated_at?: number;
  readonly created_at?: number;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** The gateway's states (gateway `journal.ts`). */
const SETTLED_OK = new Set(["INCLUDED", "SAFE", "FINAL"]);
const SETTLED_BAD = new Set([
  "REJECTED",
  "INCLUDED_REVERTED",
  "FINAL_REVERTED",
  "EXPIRED_UNSENT",
  "CANCELLED",
  "CONFLICT",
]);

const CALL: Readonly<Record<string, Bilingual>> = {
  swap: bi("the trade", "거래"),
  commit: bi("committing the decision", "결정 확정"),
  reveal: bi("revealing the decision", "결정 공개"),
  settle: bi("settling a decision", "결정 정산"),
  heartbeat: bi("the heartbeat", "생존 신호"),
  anchor: bi("anchoring the record", "기록 고정"),
  checkpoint: bi("the day's checkpoint", "하루 체크포인트"),
  stopOut: bi("a stop", "손절"),
  tighten: bi("narrowing a limit", "한도 좁히기"),
  pauseEntries: bi("pausing entries", "진입 멈춤"),
};

function fromRecord(s: StepView): TraceStep | null {
  const source = { kind: "record" as const, entry: s.entry };
  const step = (what: Bilingual, state: StepState = "done"): TraceStep => ({ at: s.at, what, state, source });
  switch (s.kind) {
    case "snapshot":
      return step(bi("Read the vault, the pool and the world price", "금고, 풀, 외부 가격을 읽음"));
    case "view":
      return step(bi("Formed a view of the market", "시장에 대한 판단을 세움"));
    case "plan":
      return step(bi("Planned a trade with exact amounts", "정확한 금액으로 거래를 계획함"));
    case "ruling": {
      if (s.detail === "approved") return step(bi("The kernel approved the trade", "커널이 거래를 승인함"));
      const gate = Number(s.detail.split(":")[1]);
      const g = GATES[gate];
      return step(
        g === undefined
          ? bi("The kernel refused the trade", "커널이 거래를 거부함")
          : bi(
              `The kernel refused the trade at gate ${gate}, ${g.en}`,
              `커널이 ${gate}번 관문(${g.ko})에서 거래를 거부함`,
            ),
        "failed",
      );
    }
    case "approval":
      return step(bi("Signed the approval for the engine", "엔진용 승인에 서명함"));
    case "decision":
      return step(bi("Committed the decision before trading", "거래 전에 결정을 확정함"));
    case "intent": {
      const st = s.state ?? "";
      const state: StepState = SETTLED_OK.has(st) ? "done" : SETTLED_BAD.has(st) ? "failed" : "running";
      return step(
        bi(`Transaction ${st.toLowerCase().replace(/_/g, " ")}`, `거래 상태: ${st.toLowerCase().replace(/_/g, " ")}`),
        state,
      );
    }
    case "fill":
      return step(
        s.state === "CONFIRMED"
          ? bi(
              "Filled, and confirmed three ways (receipt, events, balances)",
              "체결, 세 가지로 확인됨(영수증, 이벤트, 잔고)",
            )
          : bi(`Filled, recorded as ${(s.state ?? "").toLowerCase()}`, `체결, ${(s.state ?? "").toLowerCase()}로 기록`),
        s.state === "CONFIRMED" ? "done" : "failed",
      );
    case "settlement":
      return step(bi("Settled a decision at its horizon", "결정을 기한에 정산함"));
    case "anchor":
      return step(bi("Anchored the record on chain", "기록을 체인에 고정함"));
    case "keeper":
      return step(bi("The keeper acted", "키퍼가 작업함"));
    case "safety":
      return step(bi("Checked a token's safety", "토큰 안전성을 확인함"));
    case "void":
      return step(bi("Voided an earlier entry", "이전 기록을 무효화함"), "failed");
    default:
      return null; // genesis, references and the research registry's entries are not the agent's activity
  }
}

function fromIntent(i: IntentRowView): TraceStep {
  const call = CALL[i.kind] ?? bi(i.kind, i.kind);
  const st = i.state;
  const state: StepState = SETTLED_OK.has(st) ? "done" : SETTLED_BAD.has(st) ? "failed" : "running";
  const word = st.toLowerCase().replace(/_/g, " ");
  return {
    at: new Date(i.updated_at ?? i.created_at ?? 0).toISOString().replace(/\.\d{3}Z$/, "Z"),
    what: bi(`Sending ${call.en}: ${word}`, `${call.ko} 전송: ${word}`),
    state,
    source: { kind: "gateway", intent: i.intent_id },
  };
}

/** The latest steps, newest first, at most `limit`. Intents still on their way come first: they are what is happening. */
export function buildTrace(
  record: readonly StepView[] | null,
  intents: readonly IntentRowView[] | null,
  limit = 12,
): TraceStep[] {
  // the record keeps every state an intent passed through; the trace shows each intent once, at its latest state, and
  // the gateway's own row wins over the record's when both are there
  const live = (intents ?? []).map(fromIntent);
  const liveIds = new Set((intents ?? []).map((i) => i.intent_id.toLowerCase()));
  const latest = new Map<string, number>();
  (record ?? []).forEach((s, i) => {
    if (s.kind === "intent" && s.intent !== null) latest.set(s.intent.toLowerCase(), i);
  });
  const fromR = (record ?? [])
    .filter((s, i) => {
      if (s.kind !== "intent" || s.intent === null) return true;
      const id = s.intent.toLowerCase();
      return latest.get(id) === i && !liveIds.has(id);
    })
    .map(fromRecord)
    .filter((s): s is TraceStep => s !== null);
  const all = [...fromR, ...live].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const running = all.filter((s) => s.state === "running");
  const rest = all.filter((s) => s.state !== "running");
  return [...running, ...rest].slice(0, limit);
}
