// PRODUCT 4.4: the desk's decisions, one per cycle of the signed record, newest first, each with what the record says
// happened in it; refusals carry their gate, trades their amounts and transaction, skips the safety check's reason.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Entry } from "../../src/lib/answer/record";
import { countDecisions, deskDecisions } from "../../src/lib/desk/decisions";

const FIXTURE = join(__dirname, "..", "fixture", "chat", "record", "2026-11-29.jsonl");
const entries = (): Entry[] =>
  readFileSync(FIXTURE, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Entry);

const e = (seq: number, kind: string, body: Record<string, unknown> = {}): Entry => ({
  seq: String(seq),
  kind,
  at: `2026-11-29T11:${String(seq).padStart(2, "0")}:00Z`,
  body,
});

describe("the desk's decisions", () => {
  it("reads the signed record's cycles newest first: a trade confirmed, then a refusal at its gate", () => {
    const d = deskDecisions(entries());
    expect(d.map((x) => x.verdict)).toEqual(["traded", "refused"]);
    const [traded, refused] = d;
    expect(traded).toMatchObject({
      entry: 3,
      buy: true,
      amountIn: 10_000_000n,
      amountOut: 125_922_381_444_077_870_400n,
      txState: "CONFIRMED",
      decisionId: 7,
    });
    expect(traded?.txHash).toMatch(/^0x9a9a/);
    expect(refused).toMatchObject({ entry: 1, gate: 8, why: "gate 8 frequency: cooling down until 1900000540" });
    expect(countDecisions(d)).toEqual({ total: 2, traded: 1, held: 0, refused: 1, skipped: 0, other: 0 });
  });

  it("calls a cycle with no proposal held, an uncertified one skipped, and one still sending what it is", () => {
    const d = deskDecisions([
      e(0, "genesis"),
      e(1, "snapshot"),
      e(2, "snapshot"),
      e(3, "safety", { certified: false, why: "the world price came from one venue" }),
      e(4, "snapshot"),
      e(5, "ruling", { refused: false, proposal: { pool: "0xP", buy: false, amount_in: "5" } }),
      e(6, "intent", { state: "BROADCAST" }),
      e(7, "snapshot"),
      e(8, "ruling", { refused: false, proposal: { pool: "0xP", buy: true, amount_in: "7" } }),
      e(9, "fill", { verdict: "REVERTED", txHash: "0xdead" }),
    ]);
    expect(d.map((x) => x.verdict)).toEqual(["failed", "sending", "skipped", "held"]);
    expect(d[1]).toMatchObject({ txState: "BROADCAST", buy: false, amountIn: 5n });
    expect(d[2]?.why).toBe("the world price came from one venue");
    expect(countDecisions(d)).toEqual({ total: 4, traded: 0, held: 1, refused: 0, skipped: 1, other: 2 });
  });

  it("is empty, not invented, for a record with no cycle", () => {
    expect(deskDecisions([e(0, "genesis")])).toEqual([]);
    expect(countDecisions([])).toEqual({ total: 0, traded: 0, held: 0, refused: 0, skipped: 0, other: 0 });
  });
});
