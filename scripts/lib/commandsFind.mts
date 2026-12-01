/**
 * Finding the commands Daruma publishes, apart from the checker so it can be tested (PRD V12). A command in a document
 * is a line of a shell block, or a code span, that starts with a program a visitor would run; a screen must write its
 * commands through `app/src/lib/commands.ts`, so a command spelled out in any other source file is a finding of its
 * own.
 */

/** The programs a published command can start with. */
const PROGRAMS = ["uv", "pnpm", "npx", "npm", "python", "python3", "node", "tsx", "forge", "cast", "curl", "cd", "git"];
const STARTS = new RegExp(`^(${PROGRAMS.join("|")})(\\s|$)`);

export interface Found {
  /** The file, relative to the repository's root. */
  readonly file: string;
  readonly line: number;
  readonly command: string;
}

/** Every command in a Markdown document: shell-block lines (continuations joined) and code spans. */
export function fromMarkdown(file: string, text: string): Found[] {
  const out: Found[] = [];
  const lines = text.split(/\r?\n/);
  let fence: string | null = null;
  let pending: { line: number; parts: string[] } | null = null;
  lines.forEach((raw, i) => {
    const fenceMark = /^\s*```(\w*)/.exec(raw);
    if (fenceMark) {
      fence = fence === null ? (fenceMark[1] ?? "") : null;
      return;
    }
    if (fence !== null) {
      if (!["", "sh", "bash", "shell", "console"].includes(fence)) return;
      const line = raw.trim().replace(/^\$\s+/, "");
      if (pending) {
        pending.parts.push(line.replace(/\\$/, "").trim());
        if (!line.endsWith("\\")) {
          out.push({ file, line: pending.line, command: pending.parts.join(" ").replace(/\s+/g, " ").trim() });
          pending = null;
        }
        return;
      }
      if (line === "" || line.startsWith("#") || !STARTS.test(line)) return;
      if (line.endsWith("\\")) pending = { line: i + 1, parts: [line.replace(/\\$/, "").trim()] };
      else out.push({ file, line: i + 1, command: line });
      return;
    }
    for (const m of raw.matchAll(/`([^`]+)`/g)) {
      const span = (m[1] ?? "").trim();
      if (STARTS.test(span)) out.push({ file, line: i + 1, command: span });
    }
  });
  return out;
}

/** A command written out in a screen's source instead of through the registry: a module call or a program's line. */
const INLINE = /python3? -m daruma_core|uv run |pnpm [a-z:]+|npx [a-z@]/;

/** Lines of a TypeScript source, comments aside, that spell out a command. */
export function fromSource(file: string, text: string): Found[] {
  const out: Found[] = [];
  let inBlock = false;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes("*/")) inBlock = false;
      return;
    }
    if (line.startsWith("/*")) {
      inBlock = !line.includes("*/");
      return;
    }
    if (line.startsWith("//") || line.startsWith("*")) return;
    const m = INLINE.exec(line);
    if (m) out.push({ file, line: i + 1, command: line });
  });
  return out;
}

export interface Verdict {
  readonly ok: boolean;
  readonly what: string;
}

/** What a found command is: a registered one (by id), an excluded one (with why), or a finding. */
export function classify(
  found: Found,
  registered: (c: string) => { id: string } | null,
  excluded: (c: string) => { why: string } | null,
  source: boolean,
): Verdict & { id?: string } {
  const at = `${found.file}:${found.line}`;
  if (source)
    return { ok: false, what: `${at}: a command written out instead of through lib/commands.ts: ${found.command}` };
  const r = registered(found.command);
  if (r) return { ok: true, what: `${at}: ${r.id}`, id: r.id };
  const e = excluded(found.command);
  if (e) return { ok: true, what: `${at}: not run (${e.why})` };
  return { ok: false, what: `${at}: published but not registered, so nothing checks it: ${found.command}` };
}

export interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A command's words; the registry's commands hold no quotes, so a space separates them. */
export const words = (command: string): string[] => command.trim().split(/\s+/);

/** The JSON a check prints, or null when it printed something else. */
export function printedJson(r: Run): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(r.stdout);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A run passes only when it exits 0 and what it printed says what it should. */
/**
 * What a failed run said: the reason a check printed as JSON (its error, or the first field that differs, or its
 * first problem), else the end of its output.
 */
function why(r: Run): string {
  const o = printedJson(r);
  if (typeof o?.error === "string") return o.error;
  const differences = Array.isArray(o?.differences) ? (o.differences as Record<string, unknown>[]) : [];
  const first = differences[0];
  if (first !== undefined) return `${String(first.field ?? first.seq ?? "?")} differs`;
  if (Array.isArray(o?.problems) && o.problems.length > 0) return String(o.problems[0]);
  return `${r.stdout}\n${r.stderr}`.trim().split(/\r?\n/).slice(-6).join(" | ");
}

/** A command's verdict: it exits with `status` (0, or 1 for a command whose correct answer is a refusal) and `says` finds
 *  nothing wrong in what it printed. */
export function judge(command: string, r: Run, says: (r: Run) => string | null, status = 0): Verdict {
  if (r.status !== status) return { ok: false, what: `${command}: exit ${r.status ?? "none"}: ${why(r)}` };
  const wrong = says(r);
  return wrong === null ? { ok: true, what: command } : { ok: false, what: `${command}: ${wrong}` };
}
