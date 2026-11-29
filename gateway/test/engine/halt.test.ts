// PRD P9 on a local fork with the real contracts: the operator's halt holds across a restart; while halted no trade,
// commit or reveal gets a nonce, the heartbeat still goes (so the dead-man does not close positions the owner chose to
// keep); a safety halt stops even the heartbeat; only a recorded clear lifts a halt.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { Engine } from "../../src/engine/engine.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { ACCOUNTS, approvalId, Chain, tempJournalPath } from "./harness.js";

let chain: Chain;
const FAR = 4_000_000_000;
const DONE: readonly IntentState[] = ["INCLUDED", "SAFE", "FINAL"];

beforeAll(async () => {
  chain = await Chain.start(18607);
}, 900_000);

afterAll(() => chain?.stop());

function proc(path: string): { engine: Engine; journal: Journal } {
  const journal = new Journal(path, "177:agent", "halt-test");
  return {
    journal,
    engine: new Engine({
      client: chain.client(),
      journal,
      wiring: chain.wiring(),
      signer: ACCOUNTS.agent,
      leaseMs: 2_000,
    }),
  };
}

async function run(
  engine: Engine,
  id: string,
  until: readonly IntentState[],
  passes = 30,
): Promise<IntentState | undefined> {
  for (let n = 0; n < passes; n++) {
    await engine.tick();
    const s = engine.journal.intent(id)?.state;
    if (s !== undefined && until.includes(s)) return s;
    await chain.mine(1);
  }
  return engine.journal.intent(id)?.state;
}

const heartbeat = (engine: Engine, label: string): string =>
  engine.submit({
    approvalId: approvalId(label),
    terms: { kind: "heartbeat" },
    feeCeilingWei: 10n ** 17n,
    deadlineUnix: FAR,
  }).intent_id;

describe("the operator's halt", () => {
  it("survives a restart, refuses trades, keeps the heartbeat, and lifts only on a recorded clear", async () => {
    const path = tempJournalPath();
    const first = proc(path);
    first.engine.halt("OPERATOR: the owner pressed Halt");
    const d = await chain.decision(5_000_000n, ("0x" + "44".repeat(32)) as Hex);
    expect(() =>
      first.engine.submit({
        approvalId: approvalId("halted-commit"),
        terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
        feeCeilingWei: 10n ** 17n,
        deadlineUnix: FAR,
      }),
    ).toThrow(/^HALTED: OPERATOR: the owner pressed Halt/);

    // the process stops and a new one starts on the same journal: still halted
    first.journal.close();
    // a restarted process waits out its predecessor's lease, as in production; here the lease is 2 s
    await new Promise((r) => setTimeout(r, 2_100));
    const second = proc(path);
    expect(second.engine.halted()).toBe("OPERATOR: the owner pressed Halt");
    expect(() =>
      second.engine.submit({
        approvalId: approvalId("halted-swap"),
        terms: { kind: "swap", trade: d.trade },
        feeCeilingWei: 10n ** 17n,
        deadlineUnix: FAR,
      }),
    ).toThrow(/^HALTED/);
    // the heartbeat still lands, so the vault's dead-man does not open the positions the owner kept
    const hb = heartbeat(second.engine, "halted-heartbeat");
    expect(DONE).toContain(await run(second.engine, hb, DONE));

    second.engine.clearHalt("owner");
    expect(second.engine.halted()).toBeUndefined();
    expect(second.journal.eventsSince(0).some((e) => e.type === "halt.cleared")).toBe(true);
    const commit = second.engine.submit({
      approvalId: approvalId("after-clear"),
      terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
      feeCeilingWei: 10n ** 17n,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(second.engine, commit.intent_id, DONE));
  }, 300_000);

  it("a safety halt stops even the heartbeat: nothing is signed with a key that may be compromised", async () => {
    const p = proc(tempJournalPath());
    const id = heartbeat(p.engine, "before-conflict");
    p.engine.halt("NONCE_CONFLICT: a foreign transaction spent the nonce");
    const nonce = await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address });
    await run(p.engine, id, DONE, 5);
    expect(p.journal.attempts(id)).toHaveLength(0);
    expect(await chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address })).toBe(nonce);
    expect(() => heartbeat(p.engine, "after-conflict")).toThrow(/^HALTED: NONCE_CONFLICT/);
  }, 300_000);
});
