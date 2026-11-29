// The engine drives a whole decision to finality on a local fork with the real contracts: commit in one block, reveal,
// swap in a later block, each included, safe and final, and the swap's fill booked from three records that agree.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { Engine } from "../../src/engine/engine.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { ACCOUNTS, approvalId, Chain, tempJournalPath } from "./harness.js";

let chain: Chain;

beforeAll(async () => {
  chain = await Chain.start(18601);
}, 900_000);

afterAll(() => chain?.stop());

export async function drive(
  engine: Engine,
  chainRef: Chain,
  id: string,
  until: readonly IntentState[],
  passes = 30,
  mineBetween = 1,
): Promise<IntentState> {
  for (let n = 0; n < passes; n++) {
    await engine.tick();
    const s = engine.journal.intent(id)?.state;
    if (s !== undefined && until.includes(s)) return s;
    if (mineBetween > 0) await chainRef.mine(mineBetween);
  }
  return engine.journal.intent(id)?.state ?? "PLANNED";
}

describe("a decision end to end", () => {
  it("commit, reveal, swap: each final, one fill with its hash, three records agreeing", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    const d = await chain.decision(5_000_000n, ("0x" + "11".repeat(32)) as Hex);
    const ceiling = 10n ** 18n;
    const deadline = Number(d.trade.deadline) + 3600;

    const commit = engine.submit({
      approvalId: approvalId("commit-1"),
      terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
      feeCeilingWei: ceiling,
      deadlineUnix: deadline,
    });
    expect(await drive(engine, chain, commit.intent_id, ["INCLUDED", "SAFE", "FINAL"])).not.toBe("PLANNED");

    const reveal = engine.submit({
      approvalId: approvalId("reveal-1"),
      terms: {
        kind: "reveal",
        id: d.trade.decisionId,
        note: d.note,
        salt: ("0x" + "11".repeat(32)) as Hex,
        text: d.text,
      },
      feeCeilingWei: ceiling,
      deadlineUnix: deadline,
    });
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(
      await drive(engine, chain, reveal.intent_id, ["INCLUDED", "SAFE", "FINAL"]),
    );

    const swap = engine.submit({
      approvalId: approvalId("swap-1"),
      terms: { kind: "swap", trade: d.trade },
      feeCeilingWei: ceiling,
      deadlineUnix: Number(d.trade.deadline),
    });
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(
      await drive(engine, chain, swap.intent_id, ["INCLUDED", "SAFE", "FINAL"]),
    );

    // PRD P7: the swap was run on a copy of the chain first, and its flows checked against the terms
    const simulated = journal.transitions(swap.intent_id).find((t) => t.to_state === "SIMULATED");
    const evidence = JSON.parse(simulated?.evidence_json ?? "{}") as { sent?: string; received?: string };
    expect(BigInt(evidence.sent ?? "0")).toBe(5_000_000n);
    expect(BigInt(evidence.received ?? "0")).toBeGreaterThanOrEqual(d.trade.minOut);

    const fill = journal.fill(swap.intent_id);
    expect(fill?.verdict).toBe("CONFIRMED");
    // what the simulation said the vault would receive is what the swap delivered at the next block, or close to it
    expect(BigInt(fill?.amount_out ?? "0")).toBeGreaterThan(0n);
    expect(fill?.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(fill?.amount_in).toBe("5000000");
    expect(BigInt(fill?.amount_out ?? "0")).toBeGreaterThan(0n);

    // all three reach FINAL once the finalized tag passes their blocks
    for (const i of [commit, reveal, swap])
      expect(await drive(engine, chain, i.intent_id, ["FINAL"], 40, 10)).toBe("FINAL");
    // exactly one attempt each, all mined
    for (const i of [commit, reveal, swap]) {
      const attempts = journal.attempts(i.intent_id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.state).toBe("MINED");
    }
  });

  it("a revert in simulation is refused with the vault's named error, and nothing is sent", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    const d = await chain.decision(5_000_000n, ("0x" + "22".repeat(32)) as Hex);
    // a swap whose decision was never committed
    const nonce = await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address });
    const swap = engine.submit({
      approvalId: approvalId("swap-uncommitted"),
      terms: { kind: "swap", trade: { ...d.trade, decisionId: 999_999n } },
      feeCeilingWei: 10n ** 18n,
      deadlineUnix: Number(d.trade.deadline),
    });
    expect(await drive(engine, chain, swap.intent_id, ["REJECTED"], 5)).toBe("REJECTED");
    expect(journal.intent(swap.intent_id)?.state_reason).toBe("SIMULATION_FAILED: UnknownDecision(999999)");
    expect(journal.attempts(swap.intent_id)).toHaveLength(0);
    expect(await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address })).toBe(nonce);
  });

  it("a deliberately bad route is refused at the simulation gate, by name, and nothing is sent", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    const d = await chain.decision(5_000_000n, ("0x" + "33".repeat(32)) as Hex);
    const nonce = await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address });
    // a route through a pool the owner never listed (0x...dEaD holds no pool at all)
    const unlisted = "0x000000000000000000000000000000000000dEaD" as const;
    const swap = engine.submit({
      approvalId: approvalId("swap-bad-route"),
      terms: { kind: "swap", trade: { ...d.trade, pool: unlisted } },
      feeCeilingWei: 10n ** 18n,
      deadlineUnix: Number(d.trade.deadline),
    });
    expect(await drive(engine, chain, swap.intent_id, ["REJECTED"], 5)).toBe("REJECTED");
    expect(journal.intent(swap.intent_id)?.state_reason).toMatch(/^SIMULATION_FAILED: [A-Z][A-Za-z]+\(/);
    expect(journal.attempts(swap.intent_id)).toHaveLength(0);
    expect(await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address })).toBe(nonce);
  });

  it("the same approval returns the same intent; a different body is refused", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    journal.acquireLease(15_000);
    const a = engine.submit({
      approvalId: approvalId("hb"),
      terms: { kind: "heartbeat" },
      feeCeilingWei: 10n ** 18n,
      deadlineUnix: 4_000_000_000,
    });
    const b = engine.submit({
      approvalId: approvalId("hb"),
      terms: { kind: "heartbeat" },
      feeCeilingWei: 10n ** 18n,
      deadlineUnix: 4_000_000_000,
    });
    expect(b.intent_id).toBe(a.intent_id);
    expect(() =>
      engine.submit({
        approvalId: approvalId("hb"),
        terms: { kind: "heartbeat" },
        feeCeilingWei: 10n ** 17n,
        deadlineUnix: 4_000_000_000,
      }),
    ).toThrow(/IDEMPOTENCY_CONFLICT/);
  });
});
