/**
 * The chat's `/` commands (PRODUCT 4.3): each one does what it names. A question command asks the chat the question the
 * router answers (the same words a person would type); a stop command opens the status strip's own confirmation, so
 * nothing is sent without it. Only commands that work are listed: /verify and /paper join with the proof page (M4) and
 * paper mode (M6).
 */
import type { Bilingual, Lang } from "../i18n";

export type StripAct = "pause" | "halt" | "resume";

export interface Command {
  readonly name: string;
  readonly help: Bilingual;
  readonly run: { readonly kind: "ask"; readonly q: Bilingual } | { readonly kind: "strip"; readonly act: StripAct };
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export const COMMANDS: readonly Command[] = [
  {
    name: "status",
    help: bi("Is the agent running?", "에이전트가 작동 중인가요?"),
    run: { kind: "ask", q: bi("status", "상태 알려줘") },
  },
  {
    name: "positions",
    help: bi("What the vault holds", "금고가 가진 것"),
    run: { kind: "ask", q: bi("What am I holding?", "뭘 갖고 있어?") },
  },
  { name: "pnl", help: bi("Profit and loss", "손익"), run: { kind: "ask", q: bi("How am I doing?", "수익 어때?") } },
  {
    name: "limits",
    help: bi("Your limits", "나의 한도"),
    run: { kind: "ask", q: bi("What are my limits?", "한도 알려줘") },
  },
  {
    name: "why",
    help: bi("Why the last trade or refusal", "마지막 거래나 거부의 이유"),
    run: { kind: "ask", q: bi("Why didn't you trade?", "왜 거래 안 했어?") },
  },
  { name: "help", help: bi("What you can ask", "물어볼 수 있는 것"), run: { kind: "ask", q: bi("help", "도움") } },
  {
    name: "pause",
    help: bi("Pause new trades (asks first)", "신규 거래 멈춤(먼저 확인)"),
    run: { kind: "strip", act: "pause" },
  },
  {
    name: "resume",
    help: bi("Resume trading (asks first)", "거래 재개(먼저 확인)"),
    run: { kind: "strip", act: "resume" },
  },
  {
    name: "halt",
    help: bi("Halt the vault (asks first)", "금고 중지(먼저 확인)"),
    run: { kind: "strip", act: "halt" },
  },
];

/** The commands a `/` prefix could mean, in list order; none when the text is not a command. */
export function matchCommands(text: string): Command[] {
  const t = text.trim().toLowerCase();
  if (!t.startsWith("/")) return [];
  const name = t.slice(1);
  return COMMANDS.filter((c) => c.name.startsWith(name));
}

/** The command the text names exactly ("/pnl"), or null. */
export function commandOf(text: string): Command | null {
  const t = text.trim().toLowerCase();
  return COMMANDS.find((c) => `/${c.name}` === t) ?? null;
}

export function questionOf(c: Command, lang: Lang): string | null {
  return c.run.kind === "ask" ? c.run.q[lang] : null;
}

/** The event the chat sends for a stop command; the status strip listens for it and opens its confirmation. */
export const STRIP_EVENT = "daruma:strip";
