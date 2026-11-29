// PRD C7, F46: the trace names each of the agent's steps from the record the core writes (the kernel's own rulings),
// with its state; transactions still on their way come first; a source that cannot be read is said so.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseRecord, verifyRecord } from "@daruma/verify";
import { readRecord, type Entry, type StepView } from "../../src/lib/answer/record";
import { buildTrace } from "../../src/lib/answer/trace";

const CHAT = join(__dirname, "..", "fixture", "chat");
let STEPS: readonly StepView[];

beforeAll(async () => {
  const dir = join(CHAT, "record");
  const text = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
  const entries = parseRecord(text);
  const { publicKey } = JSON.parse(readFileSync(join(CHAT, "expected.json"), "utf8")) as { publicKey: string };
  expect((await verifyRecord(entries, publicKey)).ok).toBe(true);
  STEPS = readRecord(entries as unknown as Entry[]).steps;
});

describe("the activity trace", () => {
  it("names every step of the record in both languages, newest first, with its state", () => {
    const t = buildTrace(STEPS, [], 20);
    expect(t[0]?.what.en).toBe("Settled a decision at its horizon");
    const refused = t.find((s) => s.source.kind === "record" && s.source.entry === 2);
    expect(refused?.what.en).toBe("The kernel refused the trade at gate 8, frequency");
    expect(refused?.what.ko).toBe("커널이 8번 관문(빈도)에서 거래를 거부함");
    expect(refused?.state).toBe("failed");
    expect(t.find((s) => s.source.kind === "record" && s.source.entry === 4)?.what.en).toBe(
      "The kernel approved the trade",
    );
    expect(t.find((s) => s.source.kind === "record" && s.source.entry === 10)?.what.en).toBe(
      "Filled, and confirmed three ways (receipt, events, balances)",
    );
    // the record holds four states of the one swap; the trace shows it once, at its latest (found while building Y5)
    const tx = t.filter((s) => s.what.en.startsWith("Transaction"));
    expect(tx.map((s) => [s.what.en, s.state])).toEqual([["Transaction final", "done"]]);
    // the genesis is not the agent's activity
    expect(t.some((s) => s.source.kind === "record" && s.source.entry === 0)).toBe(false);
    for (const s of t) expect(s.what.ko).toMatch(/[가-힣]/);
  });

  it("puts a transaction on its way first, from the gateway's journal", () => {
    const t = buildTrace(STEPS, [
      {
        intent_id: "0x" + "11".repeat(32),
        kind: "swap",
        state: "BROADCAST",
        updated_at: Date.parse("2026-11-29T09:00:00Z"),
      },
      {
        intent_id: "0x" + "12".repeat(32),
        kind: "heartbeat",
        state: "FINAL",
        updated_at: Date.parse("2026-11-29T11:00:00Z"),
      },
    ]);
    expect(t[0]).toMatchObject({ state: "running", what: { en: "Sending the trade: broadcast" } });
    expect(t[0]?.at).toBe("2026-11-29T09:00:00Z");
    expect(t[1]).toMatchObject({ state: "done", what: { en: "Sending the heartbeat: final" } });
  });

  it("is empty, not invented, when nothing can be read", () => {
    expect(buildTrace(null, null)).toEqual([]);
  });
});
