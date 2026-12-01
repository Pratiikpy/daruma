/**
 * `pnpm commands:check` (PRD V12): every command Daruma publishes, on its screens and in its documents, is found, is
 * known, and is run as written on the committed evidence, with what it prints checked, not only its exit code.
 *
 * - The twin: recomputed from the committed frames and compared with the published view.
 * - The spread watch: the desk's view rebuilt from the latest committed frame by the recorder's own code, and the
 *   published command's figures for that frame compared with it, field by field.
 * - The record: the committed rehearsal record joined into one file as `/api/record` serves it, its signatures
 *   verified, and every ruling in it replayed with the command a decision's page gives for that ruling.
 * - The deployment check: the document's command, run exactly as it is written.
 * - The claims check: its own CI step, which this check requires to be present.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMANDS,
  excluded,
  RECORD_FILE,
  registered,
  replayCommand,
  spreadCommand,
  gasCommand,
  twinCommand,
  verifyRecordCommand,
} from "../app/src/lib/commands.ts";
import {
  classify,
  type Found,
  fromMarkdown,
  fromSource,
  judge,
  printedJson,
  type Run,
  type Verdict,
  words,
} from "./lib/commandsFind.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (p: string) => relative(root, p).replaceAll("\\", "/");
const read = (p: string) => readFileSync(join(root, p), "utf8");
/** The rehearsal's record (a fork of HSK Chain, real kernel rulings), committed as the decision page's fixture. */
const RECORD_DAYS = "app/test/fixture/decision";

function run(command: string, cwd = root): Run {
  const [cmd, ...args] = words(command);
  const r = spawnSync(cmd ?? "", args, {
    cwd,
    encoding: "utf8",
    timeout: 600_000,
    // pnpm is a .cmd script on Windows, which only a shell starts; the registry's commands are fixed strings
    shell: process.platform === "win32" && cmd === "pnpm",
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
}

function walk(dir: string, keep: (f: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "node_modules" || d.name === ".next" ? [] : walk(p, keep);
    return keep(p) ? [p] : [];
  });
}

// ------------------------------------------------------------------------------------------------- find

function discover(): { verdicts: Verdict[]; docs: Found[] } {
  const verdicts: Verdict[] = [];
  const docs: Found[] = [];
  const documents = [
    "README.md",
    "README.ko.md",
    ...walk(join(root, "docs"), (f) => f.endsWith(".md")).map(rel),
    ...walk(join(root, "packages"), (f) => /[\\/]README(\.\w+)?\.md$/.test(f)).map(rel),
  ].filter((f) => existsSync(join(root, f)));
  for (const f of documents)
    for (const found of fromMarkdown(f, read(f))) {
      const v = classify(found, registered, excluded, false);
      verdicts.push(v);
      if (v.id) docs.push(found);
    }
  const sources = walk(join(root, "app", "src"), (f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f)).map(rel);
  for (const f of sources) {
    if (f === "app/src/lib/commands.ts") continue;
    for (const found of fromSource(f, read(f))) verdicts.push(classify(found, registered, excluded, true));
  }
  // every registered command is published somewhere: a screen calls its builder, or a document holds it
  const text = sources.map(read).join("\n");
  for (const c of COMMANDS) {
    const onScreen = c.builder !== undefined && new RegExp(`\\b${c.builder}\\(`).test(text);
    const inDocs = docs.some((d) => c.pattern.test(d.command));
    if (!onScreen && !inDocs)
      verdicts.push({ ok: false, what: `${c.id}: registered but published nowhere; remove it or publish it` });
  }
  return { verdicts, docs };
}

// -------------------------------------------------------------------------------------------------- run

function checkTwin(): Verdict {
  const view = JSON.parse(read("evidence/view/twin.json")) as { seeds: number; frames: number };
  const command = twinCommand(view.seeds);
  return judge(command, run(command), (r) => {
    const out = printedJson(r);
    if (out?.ok !== true) return "the recomputed twin differs from the published view";
    return out.frames === view.frames ? null : `ran on ${String(out.frames)} frames, the view on ${view.frames}`;
  });
}

/** JSON with every object's keys in order: the desk's view and the command print the same fields in different orders. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

function checkSpread(): Verdict {
  // the desk's view as the recorder writes it, built in a scratch copy so the repository is only read
  const scratch = mkdtempSync(join(tmpdir(), "daruma-spread-"));
  try {
    cpSync(join(root, "evidence", "raw"), join(scratch, "raw"), { recursive: true });
    cpSync(join(root, "evidence", "registry"), join(scratch, "registry"), { recursive: true });
    const built = run(
      `uv run --project core --frozen python -m daruma_core.evidence view --out ${join(scratch, "raw")}`,
    );
    if (built.status !== 0) return { ok: false, what: `the desk's view could not be built: ${built.stderr.trim()}` };
    const view = JSON.parse(readFileSync(join(scratch, "view", "spread.json"), "utf8")) as {
      atMs: number;
      rows: Record<string, unknown>[];
    };
    const command = spreadCommand(view.atMs);
    return judge(command, run(command), (r) => {
      let rows: Record<string, unknown>[];
      try {
        rows = JSON.parse(r.stdout) as Record<string, unknown>[];
      } catch {
        return "it did not print the figures as JSON";
      }
      if (rows.length === 0 || rows.length !== view.rows.length)
        return `${rows.length} pools printed, ${view.rows.length} on the desk`;
      for (const row of rows) {
        const shown = view.rows.find((v) => v.pool === row.pool);
        if (!shown) return `pool ${String(row.pool)} is not on the desk`;
        for (const [k, v] of Object.entries(row))
          if (k in shown && canonical(shown[k]) !== canonical(v))
            return `pool ${String(row.pool)}: ${k} is ${JSON.stringify(v)}, the desk shows ${JSON.stringify(shown[k])}`;
      }
      return null;
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkRecord(): Verdict[] {
  const days = readdirSync(join(root, RECORD_DAYS))
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort();
  const joined = days.map((f) => readFileSync(join(root, RECORD_DAYS, f), "utf8")).join("");
  const entries = joined.split("\n").filter(Boolean);
  const rulings = entries
    .map((l) => JSON.parse(l) as { kind: string; seq: string })
    .filter((e) => e.kind === "ruling")
    .map((e) => Number(e.seq));
  if (rulings.length === 0) return [{ ok: false, what: `${RECORD_DAYS} holds no ruling to replay` }];
  // the file a visitor downloads lands where they run the command; it is ignored by git and removed afterwards
  const file = join(root, RECORD_FILE);
  const had = existsSync(file);
  if (had) return [{ ok: false, what: `${RECORD_FILE} already exists at the repository's root; move it first` }];
  writeFileSync(file, joined);
  try {
    const out: Verdict[] = [];
    const verify = verifyRecordCommand();
    out.push(
      judge(verify, run(verify), (r) => {
        const o = printedJson(r);
        return o?.ok === true && o.count === entries.length
          ? null
          : `verified ${String(o?.count)} of ${entries.length}`;
      }),
    );
    // the form a decision's page publishes, with the deployment's anchors: the rehearsal's record was signed on a fork,
    // so the testnet vault's book holds none of its anchors and the verifier must refuse to call it that vault's
    const testnet = JSON.parse(readFileSync(join(root, "deployments", "133.json"), "utf8")) as {
      contracts: { vault: string };
      transactions: { block: number | string }[];
    };
    const anchored = verifyRecordCommand({
      rpc: "https://testnet.hsk.xyz",
      vault: testnet.contracts.vault,
      fromBlock: BigInt(Math.min(...testnet.transactions.map((t) => Number(t.block)))),
    });
    out.push(
      judge(
        anchored,
        run(anchored),
        (r) => {
          const o = printedJson(r);
          const problems = Array.isArray(o?.problems) ? (o.problems as unknown[]) : [];
          // refused for what the record is, not because the chain could not be asked
          return o?.ok === false &&
            o.authenticated === false &&
            problems.some((p) => String(p).includes("names another vault")) &&
            !problems.some((p) => String(p).includes("could not be read"))
            ? null
            : `a record signed elsewhere was not refused for this vault (${problems.map(String).join("; ")})`;
        },
        1,
      ),
    );
    for (const seq of rulings) {
      const replay = replayCommand(seq);
      out.push(
        judge(replay, run(replay), (r) => {
          const o = printedJson(r);
          if (o?.ok !== true) return "the ruling was not reproduced";
          return o.rulings === 1 && o.reproduced === 1
            ? null
            : `${String(o.reproduced)} of ${String(o.rulings)} reproduced`;
        }),
      );
    }
    return out;
  } finally {
    rmSync(file, { force: true });
  }
}

/** The proof screen's gas command, as it publishes it for the testnet deployment: it must read the vault's decisions. */
function checkGas(): Verdict {
  const testnet = JSON.parse(readFileSync(join(root, "deployments", "133.json"), "utf8")) as {
    contracts: { vault: string };
    transactions: { block: number | string }[];
  };
  const command = gasCommand({
    rpc: "https://testnet.hsk.xyz",
    vault: testnet.contracts.vault,
    fromBlock: BigInt(Math.min(...testnet.transactions.map((t) => Number(t.block)))),
  });
  return judge(command, run(command), (r) => {
    const o = printedJson(r);
    return o?.ok === true && typeof o.decisions === "number" && typeof o.settledCycles === "number"
      ? null
      : "it did not read the vault's decisions";
  });
}

function checkDocuments(docs: readonly Found[]): Verdict[] {
  return docs
    .filter((d) => registered(d.command)?.id === "deploy-check")
    .map((d) =>
      judge(d.command, run(d.command), (r) =>
        /are the compiled code/.test(r.stdout) ? null : "it did not confirm the compiled code",
      ),
    );
}

function checkClaimsStep(): Verdict {
  const steps = read("scripts/ci-local.mts");
  return /args: \["claims:check"\]/.test(steps)
    ? { ok: true, what: "pnpm claims:check: run by its own CI step, Claims" }
    : { ok: false, what: "pnpm claims:check is published but no CI step runs it" };
}

// ------------------------------------------------------------------------------------------------- main

const { verdicts, docs } = discover();
/** The registered commands this script runs, each by its own check above: a command registered and never run fails. */
const RUN = new Set(["twin", "spread", "replay", "verify-record", "gas", "deploy-check", "claims"]);
const unrun: Verdict[] = COMMANDS.filter((c) => !RUN.has(c.id)).map((c) => ({
  ok: false,
  what: `${c.id}: registered but never run by this check`,
}));
const ran = [
  checkTwin(),
  checkSpread(),
  ...checkRecord(),
  checkGas(),
  ...checkDocuments(docs),
  checkClaimsStep(),
  ...unrun,
];
let failed = 0;
for (const v of [...verdicts, ...ran]) {
  if (!v.ok) failed++;
  console.log(`${v.ok ? "PASS" : "FAIL"}  ${v.what}`);
}
console.log(failed ? `\n${failed} published command(s) failed` : `\nEvery published command found, known and run`);
process.exit(failed ? 1 : 0);
