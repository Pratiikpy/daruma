/**
 * The last step before the user sees a reply (PRD C3, C4, C8): every line in each language through the number checker
 * and the narration screen, against what the turn read. A line that fails is not shown; the whole reply is replaced by
 * one built only from the turn's facts, and the violations are kept for the trace. A Korean line whose figures differ
 * from its English line is shown in English (the figure lock). The same gate takes a model's reply (`fromWriter`), so
 * a second writer can only ever say what the turn computed.
 */
import type { Bilingual } from "../controls/proposal";
import { sameFigures } from "./numbers";
import { screen, summary, type Violation } from "./screen";
import type { Chart } from "./chart";
import type { Answer, Line, Source } from "./types";

export interface Reply {
  readonly kind: Answer["kind"];
  readonly lines: readonly Line[];
  readonly receipt: readonly Source[];
  /** The chart the app drew; a replaced reply keeps it, since no writer touched it. */
  readonly chart: Chart | null;
  /** Whether the reply was replaced, and what the screens found. */
  readonly replaced: boolean;
  readonly violations: readonly Violation[];
}

function gate(a: Answer, lines: readonly Line[], quoteDecimals: number): Reply {
  const violations: Violation[] = [];
  const checked: Line[] = lines.map((l) => {
    // the figure lock: a translation may not carry a figure the source does not, nor drop one
    const ko = sameFigures(l.text.en, l.text.ko) ? l.text.ko : l.text.en;
    return { ...l, text: { en: l.text.en, ko } };
  });
  // an answer about holdings or limits need not recount the day's refusals; an answer about what happened must
  const activity = a.activity === null || a.kind === "activity" ? a.activity : { ...a.activity, refusals: [] };
  for (const lang of ["en", "ko"] as const) {
    const whole = checked.map((l) => l.text[lang]).join("\n");
    const s = screen(whole, a.known, activity);
    if (!s.ok) violations.push(...s.violations);
  }
  const chart = a.chart ?? null;
  if (violations.length === 0)
    return { kind: a.kind, lines: checked, receipt: a.receipt, chart, replaced: false, violations };
  const r: Bilingual = summary(a.activity, quoteDecimals);
  return {
    kind: a.kind,
    lines: [
      {
        text: r,
        tag: a.activity === null ? { kind: "missing" } : { kind: "computed", from: a.receipt.map((s) => s.id) },
      },
    ],
    receipt: a.receipt,
    chart,
    replaced: true,
    violations,
  };
}

/** The builders' own answer, screened like any other. */
export function finalize(a: Answer, quoteDecimals: number): Reply {
  return gate(a, a.lines, quoteDecimals);
}

/**
 * Another writer's reply (a model's, when one is configured) to the same turn: shown only if it passes the same screens
 * against the same facts. Its lines carry the tag of the answer it rewrote; it cannot add a source.
 */
export function fromWriter(a: Answer, text: Bilingual, quoteDecimals: number): Reply {
  const tag = a.lines[0]?.tag ?? { kind: "missing" as const };
  return gate(a, [{ text, tag }], quoteDecimals);
}
