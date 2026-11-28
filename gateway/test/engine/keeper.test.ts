// The keeper's own engine on a fork with the real contracts: its key may write the reference and take a fired stop,
// the agent's may not write the reference, the keeper's may not trade, and a silent agent's position closed out by the
// keeper is booked from the StopOut event with the keeper as the caller (PRD V11).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, parseAbi, type Hex } from "viem";
import { AGENT_KINDS, KEEPER_KINDS, type Terms, type Wiring } from "../../src/engine/calls.js";
import { approvalIdFor, Engine } from "../../src/engine/engine.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { ACCOUNTS, approvalId, Chain, POOL, tempJournalPath, WHSK } from "./harness.js";

let chain: Chain;
const CEILING = 10n ** 17n;
const FAR = 4_000_000_000;
const DONE: readonly IntentState[] = ["INCLUDED", "SAFE", "FINAL", "CANCELLED"];
const KEEPER_APPROVAL_KEY = new Uint8Array(32).fill(5);

/** A keeper approval as the core's keeper mints it (core/src/daruma_core/kernel/approval.py). */
function keeperApproval(label: string, terms: Terms, deadlineUnix = FAR) {
  const body = { terms, feeCeilingWei: CEILING, deadlineUnix };
  const w = { ...chain.wiring(), agent: ACCOUNTS.keeper.address };
  return { approvalId: approvalIdFor(KEEPER_APPROVAL_KEY, w, body), ...body, label };
}

beforeAll(async () => {
  chain = await Chain.start(18606);
}, 900_000);

afterAll(() => chain?.stop());

function engine(role: "agent" | "keeper"): { engine: Engine; journal: Journal } {
  const signer = role === "agent" ? ACCOUNTS.agent : ACCOUNTS.keeper;
  const journal = new Journal(tempJournalPath(), `177:${role}`, role);
  const wiring: Wiring = { ...chain.wiring(), agent: signer.address, feed: chain.feed };
  return {
    journal,
    engine: new Engine({
      client: chain.client(),
      journal,
      wiring,
      signer,
      kinds: role === "agent" ? AGENT_KINDS : KEEPER_KINDS,
      // the keeper's approvals are checked as production checks them, under the keeper's own key
      ...(role === "keeper" ? { approvalKey: KEEPER_APPROVAL_KEY } : {}),
      timings: { inclusionTimeoutBlocks: 2, dropTimeoutBlocks: 2, conflictConfirmBlocks: 3, maxRebroadcasts: 10 },
    }),
  };
}

async function run(p: { engine: Engine; journal: Journal }, id: string): Promise<IntentState> {
  for (let n = 0; n < 40; n++) {
    await p.engine.tick();
    const s = p.journal.intent(id)?.state;
    if (s !== undefined && DONE.includes(s)) return s;
    if (s === "REJECTED") return s;
    await chain.mine(1);
  }
  return p.journal.intent(id)?.state ?? "PLANNED";
}

const feedAbi = parseAbi(["function refOf(address) view returns (int24 tick, uint64 updatedAt, uint24 budget)"]);

describe("the keeper's engine", () => {
  it("writes the reference; the agent's engine may not, and the keeper's may not trade", async () => {
    const keeper = engine("keeper");
    const before = await chain.client().public.readContract({
      address: chain.feed,
      abi: feedAbi,
      functionName: "refOf",
      args: [POOL],
    });
    const id = keeper.engine.submit(
      keeperApproval("ref-1", { kind: "refUpdate", pool: POOL, tick: before[0] + 40 }),
    ).intent_id;
    expect(DONE).toContain(await run(keeper, id));
    const after = await chain.client().public.readContract({
      address: chain.feed,
      abi: feedAbi,
      functionName: "refOf",
      args: [POOL],
    });
    expect(after[0]).toBe(before[0] + 40);
    const agent = engine("agent");
    expect(() =>
      agent.engine.submit({
        approvalId: approvalId("ref-agent"),
        terms: { kind: "refUpdate", pool: POOL, tick: after[0] },
        feeCeilingWei: CEILING,
        deadlineUnix: FAR,
      }),
    ).toThrow(/may not make a refUpdate/);
    expect(() =>
      keeper.engine.submit(
        keeperApproval("keeper-commit", {
          kind: "commit",
          commitHash: keccak256("0x01") as Hex,
          executionHash: keccak256("0x02") as Hex,
        }),
      ),
    ).toThrow(/may not make a commit/);
    // a step beyond the feed's bound is refused in simulation, and nothing is sent
    const far = keeper.engine.submit(
      keeperApproval("ref-far", { kind: "refUpdate", pool: POOL, tick: after[0] + 5_000 }),
    ).intent_id;
    expect(await run(keeper, far)).toBe("REJECTED");
    expect(keeper.journal.intent(far)?.state_reason).toMatch(/StepTooLarge/);
  });

  it("refuses an approval the keeper's key did not sign", async () => {
    const keeper = engine("keeper");
    expect(() =>
      keeper.engine.submit({
        approvalId: approvalId("forged"),
        terms: { kind: "checkpoint" },
        feeCeilingWei: CEILING,
        deadlineUnix: FAR,
      }),
    ).toThrow(/TERMS_MISMATCH/);
  });

  it("closes a silent agent's position out, booked from StopOut with the keeper as the caller", async () => {
    await chain.refreshReference();
    const agent = engine("agent");
    const salt = keccak256(new TextEncoder().encode("strand")) as Hex;
    const d = await chain.decision(3_000_000n, salt);
    for (const [label, terms] of [
      ["k-commit", { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash }],
      ["k-reveal", { kind: "reveal", id: d.trade.decisionId, note: d.note, salt, text: d.text }],
      ["k-swap", { kind: "swap", trade: d.trade }],
    ] as const) {
      const id = agent.engine.submit({
        approvalId: approvalId(label),
        terms,
        feeCeilingWei: CEILING,
        deadlineUnix: label === "k-swap" ? Number(d.trade.deadline) : FAR,
      }).intent_id;
      expect(DONE).toContain(await run(agent, id));
    }
    // two hours and more without a heartbeat: the dead-man rule, which anyone may act on
    await chain.warp(7_300);
    await chain.refreshReference();
    const keeper = engine("keeper");
    const id = keeper.engine.submit(
      keeperApproval("k-stop", { kind: "stopOut", asset: WHSK, maxSliceIn: 10n ** 24n }),
    ).intent_id;
    expect(DONE).toContain(await run(keeper, id));
    const fill = keeper.journal.fill(id);
    expect(fill?.verdict).toBe("CONFIRMED");
    expect(BigInt(fill?.amount_in ?? "0")).toBeGreaterThan(0n);
  });
});
