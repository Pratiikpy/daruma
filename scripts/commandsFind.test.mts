/**
 * Z6 (PRD V12): the published-commands check fails when a published command fails, when it prints the wrong thing,
 * when a document publishes a command nobody registered, and when a screen spells a command out instead of taking it
 * from the registry.
 */
import { describe, expect, it } from "vitest";
import { excluded, registered } from "../app/src/lib/commands.ts";
import { classify, fromMarkdown, fromSource, judge, printedJson, type Run } from "./lib/commandsFind.mts";

const ok: Run = { status: 0, stdout: '{"ok": true, "count": 40}', stderr: "" };

describe("finding published commands", () => {
  it("reads shell blocks, joins continued lines and reads code spans; prose is not a command", () => {
    const doc = [
      "Run `pnpm claims:check` before a release; the `deployments/133.json` file is the manifest.",
      "",
      "```sh",
      "# a comment",
      "uv run --project core python -m daruma_core.deploy testnet \\",
      "  --key-file x.env \\",
      "  --follow",
      "uv run --project core python -m daruma_core.deploy.check deployments/133.json",
      "```",
      "",
      "```json",
      '{"uv": "not a command"}',
      "```",
    ].join("\n");
    expect(fromMarkdown("docs/X.md", doc).map((f) => [f.line, f.command])).toEqual([
      [1, "pnpm claims:check"],
      [5, "uv run --project core python -m daruma_core.deploy testnet --key-file x.env --follow"],
      [8, "uv run --project core python -m daruma_core.deploy.check deployments/133.json"],
    ]);
  });

  it("finds a command spelled out in a screen's source, comments aside", () => {
    const src = [
      "/**",
      " * written by `python -m daruma_core.analysis twin`",
      " */",
      "// python -m daruma_core.execution is what the recorder runs",
      "const x = <code>python -m daruma_core.ledger replay x.jsonl</code>;",
    ].join("\n");
    expect(fromSource("app/src/X.tsx", src).map((f) => f.line)).toEqual([5]);
  });
});

describe("judging them", () => {
  it("a document's unregistered command fails, an excluded one names why, a registered one passes", () => {
    const at = (command: string) => ({ file: "docs/X.md", line: 3, command });
    const unknown = classify(
      at("cd core && uv run python -m daruma_core.deploy.check ../deployments/133.json"),
      registered,
      excluded,
      false,
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.what).toContain("published but not registered");
    const deploy = classify(
      at("uv run --project core python -m daruma_core.deploy testnet --follow"),
      registered,
      excluded,
      false,
    );
    expect(deploy).toMatchObject({ ok: true });
    expect(deploy.what).toContain("spends funds");
    expect(classify(at("pnpm claims:check"), registered, excluded, false)).toMatchObject({ ok: true, id: "claims" });
  });

  it("a command spelled out in a screen fails even when it is a registered one", () => {
    const found = {
      file: "app/src/X.tsx",
      line: 5,
      command: "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl",
    };
    expect(classify(found, registered, excluded, true).ok).toBe(false);
  });

  it("a failing command fails, with the end of what it printed", () => {
    const v = judge("uv run x", { status: 1, stdout: '{"ok": false}', stderr: "boom" }, () => null);
    expect(v.ok).toBe(false);
    expect(v.what).toContain("exit 1");
    expect(v.what).toContain("boom");
  });

  it("a command that exits 0 but prints the wrong thing fails", () => {
    const says = (r: Run) => (printedJson(r)?.count === 41 ? null : "verified 40 of 41");
    expect(judge("uv run x", ok, says)).toEqual({ ok: false, what: "uv run x: verified 40 of 41" });
    expect(judge("uv run x", { ...ok, stdout: "not json" }, (r) => (printedJson(r) ? null : "no JSON")).ok).toBe(false);
    expect(judge("uv run x", ok, () => null)).toEqual({ ok: true, what: "uv run x" });
  });

  it("a command whose right answer is a refusal must exit 1 and print the refusal", () => {
    const refused: Run = { status: 1, stdout: '{"ok": false, "authenticated": false}', stderr: "" };
    const says = (r: Run) => (printedJson(r)?.authenticated === false ? null : "not refused");
    expect(judge("uv run x", refused, says, 1)).toEqual({ ok: true, what: "uv run x" });
    // passing where it should refuse, or crashing, is a failure
    expect(judge("uv run x", ok, says, 1).ok).toBe(false);
    expect(judge("uv run x", { status: 2, stdout: "", stderr: "Traceback" }, says, 1).ok).toBe(false);
  });
});

describe("saying why", () => {
  it("names the first difference a check printed, or its error", () => {
    const differs: Run = { status: 1, stdout: '{"ok": false, "differences": [{"field": "rows[0]"}]}', stderr: "" };
    expect(judge("c", differs, () => null).what).toBe("c: exit 1: rows[0] differs");
    const error: Run = {
      status: 1,
      stdout: '{"ok": false, "error": "entry 4 of the record is not a ruling"}',
      stderr: "",
    };
    expect(judge("c", error, () => null).what).toBe("c: exit 1: entry 4 of the record is not a ruling");
  });
});
