// Refusals are read from the signed record only when it verifies (PRD C4): the core's own fixture record, split into
// its daily files as the core writes them, yields its one refused ruling; a tampered record and a record signed by
// another key yield nothing to believe.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { refusalsIn } from "../../src/server/activity";

const FIXTURE = join(__dirname, "..", "..", "..", "packages", "verify", "test", "fixture");
const record = readFileSync(join(FIXTURE, "record.jsonl"), "utf8");
const { publicKey } = JSON.parse(readFileSync(join(FIXTURE, "expected.json"), "utf8")) as { publicKey: string };

const dirs: string[] = [];
function asDailyFiles(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "daruma-record-"));
  dirs.push(dir);
  const byDay = new Map<string, string[]>();
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const day = (JSON.parse(line) as { at: string }).at.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), line]);
  }
  for (const [day, lines] of byDay) writeFileSync(join(dir, `${day}.jsonl`), lines.join("\n") + "\n");
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("refusals from the signed record", () => {
  it("reads the refused ruling, with its entry and reason, from a record that verifies", async () => {
    const r = await refusalsIn(asDailyFiles(record), 0, publicKey);
    expect(r).toEqual([{ reason: "gate 8 frequency: cooling down until 1795853367", entry: 3 }]);
  });

  it("keeps only the window asked for", async () => {
    expect(await refusalsIn(asDailyFiles(record), Date.parse("2026-11-29T00:00:00Z") / 1000, publicKey)).toEqual([]);
  });

  it("believes nothing from a tampered record or one signed by another key", async () => {
    const tampered = record.replace("cooling down", "cooling d0wn");
    expect(await refusalsIn(asDailyFiles(tampered), 0, publicKey)).toBeNull();
    expect(await refusalsIn(asDailyFiles(record), 0, "00".repeat(32))).toBeNull();
  });

  it("says it could not read a directory that is not there", async () => {
    expect(await refusalsIn(join(tmpdir(), "no-such-record-dir-daruma"), 0, publicKey)).toBeNull();
  });
});
