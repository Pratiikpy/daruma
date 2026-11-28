// The verifier on a record the Python core wrote (core/scripts/ledger_fixture.py): the same head, every signature,
// the anchors, and a changed byte anywhere caught. Web Crypto only, as in a browser.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  byCodePoint,
  canonical,
  parse,
  tamper,
  verifyAll,
  verifyAnchors,
  verifyRecord,
  type Anchored,
  type Entry,
} from "../src/index.js";

const dir = new URL("./fixture/", import.meta.url);
const text = readFileSync(new URL("record.jsonl", dir), "utf8");
const expected = JSON.parse(readFileSync(new URL("expected.json", dir), "utf8")) as {
  head: string;
  count: number;
  publicKey: string;
  anchored: Anchored[];
};

describe("the record the core wrote", () => {
  it("recomputes the core's head, with every signature checked against the genesis key", async () => {
    const entries = parse(text);
    const v = await verifyRecord(entries, expected.publicKey);
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.head).toBe(expected.head);
    expect(v.count).toBe(expected.count);
  });

  it("has an entry of every kind, crosses midnight, and holds Korean text", () => {
    const entries = parse(text);
    expect(new Set(entries.map((e) => e.kind))).toEqual(
      new Set([
        "genesis",
        "snapshot",
        "ruling",
        "approval",
        "decision",
        "intent",
        "fill",
        "anchor",
        "settlement",
        "void",
        "view",
      ]),
    );
    expect(new Set(entries.map((e) => e.at.slice(0, 10)))).toEqual(new Set(["2026-11-28", "2026-11-29"]));
    expect(text).toContain("매수");
  });

  it("checks the book's anchors against the record", () => {
    expect(verifyAnchors(parse(text), expected.anchored)).toEqual([]);
    const shortened = parse(text).slice(0, 5);
    expect(verifyAnchors(shortened, expected.anchored).join(" ")).toMatch(/truncated/);
  });

  it("finds a changed byte wherever it is, with the entry that broke", async () => {
    const lines = text.split("\n").filter((l) => l !== "");
    let caught = 0;
    for (let n = 0; n < lines.length; n++) {
      const line = lines[n] as string;
      // a digit inside the body of entry n: the edit a forger would make to a number
      const at = line.indexOf('"body":') + line.slice(line.indexOf('"body":')).search(/[0-9]/);
      const edited = [...lines.slice(0, n), tamper(line, at), ...lines.slice(n + 1)].join("\n");
      const v = await verifyRecord(parse(edited), expected.publicKey);
      expect(v.ok).toBe(false);
      expect(v.brokenAt).toBe(n);
      caught++;
    }
    expect(caught).toBe(expected.count);
  });

  it("refuses a record re-signed under another key, and one with a number where the core writes a string", async () => {
    const entries = parse(text);
    expect((await verifyRecord(entries, "00".repeat(32))).ok).toBe(false);
    const withNumber = entries.map((e, i): Entry => (i === 2 ? { ...e, body: { ...e.body, snapshot: 1 } } : e));
    const v = await verifyRecord(withNumber, expected.publicKey);
    expect(v.ok).toBe(false);
    expect(v.brokenAt).toBe(2);
  });

  it("writes canonical JSON exactly as the core does", () => {
    expect(canonical({ b: "2", a: ["x", { d: true, c: null }] })).toBe('{"a":["x",{"c":null,"d":true}],"b":"2"}');
    for (const line of text.split("\n").filter((l) => l !== "")) {
      expect(canonical(JSON.parse(line))).toBe(line);
    }
  });
});

// Lines edited by hand without the key: the Python verifier rejects every one of these too
// (core/tests/test_ledger.py, test_both_verifiers_reject_the_same_hand_edits).
export const EDITS: readonly [string, (line: string) => string][] = [
  ["seq written as a number", (l) => l.replace(/"seq":"(\d+)"/, '"seq":$1')],
  ["seq with a leading zero", (l) => l.replace(/"seq":"(\d+)"/, '"seq":"0$1"')],
  ["an upper-case signature", (l) => l.replace(/"sig":"([0-9a-f]+)"/, (_m, h: string) => `"sig":"${h.toUpperCase()}"`)],
  ["an extra field outside the hash", (l) => `${l.slice(0, -1)},"display":"FORGED"}`],
  ["whitespace added", (l) => l.replace('"kind":', '"kind": ')],
  ["a duplicated key", (l) => l.replace('"kind":', '"kind":"genesis","kind":')],
];

describe("what a forger without the key can and cannot do", () => {
  it("both verifiers reject every hand edit of a line, signed fields untouched", async () => {
    const lines = text.split("\n").filter((l) => l !== "");
    for (const [name, edit] of EDITS) {
      const edited = lines.map((l, i) => (i === 3 ? edit(l) : l)).join("\n");
      expect(edited, name).not.toBe(lines.join("\n"));
      const v = await verifyRecord(parse(edited), expected.publicKey);
      expect(v.ok, name).toBe(false);
      expect(v.brokenAt, name).toBe(3);
    }
  });

  // thousands of edited records, each verified in full: seconds of work, given a limit of its own
  it("a change at any byte of an entry is caught or makes the line unreadable", { timeout: 60_000 }, async () => {
    const lines = text.split("\n").filter((l) => l !== "");
    for (const n of [0, 3, lines.length - 1]) {
      const line = lines[n] as string;
      for (let at = 0; at < line.length; at++) {
        const edited = [...lines.slice(0, n), tamper(line, at), ...lines.slice(n + 1)].join("\n");
        let entries: Entry[];
        try {
          entries = parse(edited);
        } catch {
          continue; // no longer JSON: refused before verification
        }
        const v = await verifyRecord(entries, expected.publicKey);
        expect(v.ok, `entry ${n}, byte ${at}`).toBe(false);
      }
    }
  });

  it("checks the anchors against the book's own count and last root", async () => {
    const book = { anchorCount: expected.anchored.length, lastRoot: expected.anchored.at(-1)?.root ?? "" };
    const all = await verifyAll(text, expected.anchored, book, expected.publicKey);
    expect(all.anchorProblems).toEqual([]);
    expect(all.ok).toBe(true);
    const partial = await verifyAll(text, expected.anchored.slice(0, 1), book, expected.publicKey);
    expect(partial.ok).toBe(false);
    expect(partial.anchorProblems.join(" ")).toMatch(/book holds 2 anchors, 1 were read/);
    const junk = await verifyAll("{not json", expected.anchored, book, expected.publicKey);
    expect(junk.ok).toBe(false);
  });

  it("sorts keys by code point, as the core does", () => {
    expect(["！", "\u{1f600}", "a"].sort(byCodePoint)).toEqual(["a", "！", "\u{1f600}"]);
    expect(text).toContain("emoji key");
  });
});
