// The engine review's findings, each reproduced on a local fork with the real contracts, then shown fixed: a cancel
// racing a pass, an attempt stored by a process that stopped before moving its intent, a conflict that a late receipt
// resolves, a key used outside the journal, a donation in the same block as a swap, a reorg that orphans a fill, a
// chain that becomes shorter than the inclusion, and approvals the risk kernel did not sign.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { encodeFunctionData, keccak256, parseAbi, type Hex } from "viem";
import { decisionBookAbi } from "@daruma/abi";
import { approvalIdFor, Engine, MAX_FEE_CEILING_WEI } from "../../src/engine/engine.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { ACCOUNTS, approvalId, Chain, tempJournalPath, USDT, WHSK } from "./harness.js";

let chain: Chain;
const CEILING = 10n ** 17n;
const FAR = 4_000_000_000;
const DONE: readonly IntentState[] = ["INCLUDED", "SAFE", "FINAL", "CANCELLED"];
const TIMINGS = { inclusionTimeoutBlocks: 2, dropTimeoutBlocks: 2, conflictConfirmBlocks: 3, maxRebroadcasts: 10 };

beforeAll(async () => {
  chain = await Chain.start(18605);
}, 900_000);

afterAll(() => chain?.stop());

interface Proc {
  engine: Engine;
  journal: Journal;
}

function proc(path = tempJournalPath(), approvalKey?: Uint8Array): Proc {
  const journal = new Journal(path, "177:agent", "review");
  const engine = new Engine({
    client: chain.client(),
    journal,
    wiring: chain.wiring(),
    signer: ACCOUNTS.agent,
    timings: TIMINGS,
    ...(approvalKey === undefined ? {} : { approvalKey }),
    crash: (point) => {
      if (point === stopAt) {
        stopAt = null;
        throw new Error(`CRASH at ${point}`);
      }
    },
  });
  return { engine, journal };
}
let stopAt: string | null = null;

async function run(p: Proc, id: string, until: readonly IntentState[] = DONE, passes = 40): Promise<IntentState> {
  for (let n = 0; n < passes; n++) {
    await p.engine.tick();
    const s = p.journal.intent(id)?.state;
    if (s !== undefined && until.includes(s)) return s;
    await chain.mine(1);
  }
  return p.journal.intent(id)?.state ?? "PLANNED";
}

function heartbeat(p: Proc, label: string): string {
  return p.engine.submit({
    approvalId: approvalId(label),
    terms: { kind: "heartbeat" },
    feeCeilingWei: CEILING,
    deadlineUnix: FAR,
  }).intent_id;
}

async function nonce(): Promise<number> {
  return chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address, blockTag: "latest" });
}

/** Commit and reveal a decision, then submit its swap. */
async function swap(p: Proc, label: string, amountIn: bigint): Promise<{ id: string; amountIn: bigint }> {
  await chain.refreshReference();
  const salt = keccak256(new TextEncoder().encode(label));
  const d = await chain.decision(amountIn, salt);
  const c = p.engine.submit({
    approvalId: approvalId(`${label}-commit`),
    terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
    feeCeilingWei: CEILING,
    deadlineUnix: FAR,
  });
  expect(DONE).toContain(await run(p, c.intent_id));
  const r = p.engine.submit({
    approvalId: approvalId(`${label}-reveal`),
    terms: { kind: "reveal", id: d.trade.decisionId, note: d.note, salt, text: d.text },
    feeCeilingWei: CEILING,
    deadlineUnix: FAR,
  });
  expect(DONE).toContain(await run(p, r.intent_id));
  const s = p.engine.submit({
    approvalId: approvalId(`${label}-swap`),
    terms: { kind: "swap", trade: d.trade },
    feeCeilingWei: CEILING,
    deadlineUnix: Number(d.trade.deadline),
  });
  return { id: s.intent_id, amountIn };
}

describe("the engine review's findings", () => {
  it("F1: a cancel that lands while a pass waits on the chain is never undone by that pass", async () => {
    const p = proc();
    const id = heartbeat(p, "race");
    await p.engine.tick(); // PLANNED -> VERIFIED
    expect(p.journal.intent(id)?.state).toBe("VERIFIED");
    // the pass reads the intent as VERIFIED, then waits on the pre-send simulation (eth_simulateV1, PRD P7); the cancel
    // arrives meanwhile
    chain.rules.push({
      method: "eth_simulateV1",
      action: "hook",
      times: 1,
      hook: () => void p.engine.requestCancel(id),
    });
    await p.engine.tick();
    chain.rules.length = 0;
    expect(p.journal.intent(id)?.state).toBe("REJECTED");
    expect(p.journal.transitions(id).map((t) => t.to_state)).toEqual(["PLANNED", "VERIFIED", "REJECTED"]);
    expect(p.journal.attempts(id)).toHaveLength(0);
    expect(p.journal.eventsSince(0).some((e) => e.type === "engine.stale")).toBe(true);
  });

  it("a simulation slower than the lease still lets the pass write its verdict (testnet, 2026-12-01)", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "review-lease");
    const leaseMs = 300;
    const engine = new Engine({
      client: chain.client(),
      journal,
      wiring: chain.wiring(),
      signer: ACCOUNTS.agent,
      timings: TIMINGS,
      leaseMs,
    });
    const id = heartbeat({ engine, journal }, "slow-sim");
    await engine.tick(); // PLANNED -> VERIFIED
    // the node takes three leases' time to answer the simulation, as a fresh fork on a paced public RPC did
    chain.rules.push({
      method: "eth_simulateV1",
      action: "hook",
      times: 1,
      hook: () => new Promise((resolve) => setTimeout(resolve, leaseMs * 3)),
    });
    await engine.tick();
    chain.rules.length = 0;
    expect(journal.intent(id)?.state).not.toBe("VERIFIED");
    expect(journal.eventsSince(0).some((e) => e.type === "engine.pass-failed")).toBe(false);
    journal.close();
  });

  it("F3, F4: an attempt stored by a process that stopped before moving its intent is sent, never signed again", async () => {
    const before = await nonce();
    const path = tempJournalPath();
    const first = proc(path);
    const id = heartbeat(first, "stored");
    stopAt = "K2";
    // the process stops right after the nonce is assigned
    for (let n = 0; n < 4 && first.journal.intent(id)?.state !== "NONCE_ASSIGNED"; n++) {
      await first.engine.tick().catch((error: unknown) => {
        if (!(error instanceof Error && error.message.includes("CRASH"))) throw error;
      });
    }
    stopAt = null;
    const held = first.journal.intent(id);
    expect(held?.state).toBe("NONCE_ASSIGNED");
    // what an older build could leave behind: the signed bytes stored, the intent not yet moved, nothing sent
    const fees = await chain.client().public.estimateFeesPerGas();
    const raw = await ACCOUNTS.agent.signTransaction({
      type: "eip1559",
      chainId: 177,
      nonce: held?.nonce ?? 0,
      to: held?.to_addr as Hex,
      data: held?.data as Hex,
      value: 0n,
      gas: 200_000n,
      maxFeePerGas: fees.maxFeePerGas * 3n,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 1n,
    });
    first.journal.insertAttempt({
      attempt_id: `${id}:0`,
      intent_id: id,
      seq: 0,
      tx_hash: keccak256(raw),
      raw_tx: raw,
      max_fee_wei: (fees.maxFeePerGas * 3n).toString(),
      max_priority_wei: (fees.maxPriorityFeePerGas ?? 1n).toString(),
      gas_limit: 200_000,
      is_cancel: 0,
    });
    first.journal.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE lease SET expires_at = 0");
    db.close();
    const after = proc(path);
    expect(DONE).toContain(await run(after, id));
    const attempts = after.journal.attempts(id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.tx_hash).toBe(keccak256(raw));
    expect(attempts[0]?.state).toBe("MINED");
    expect(after.journal.transitions(id).some((t) => t.reason === "a stored attempt found on restart")).toBe(true);
    expect(await nonce()).toBe(before + 1);
  });

  it("F8: a conflict declared while our receipt was hidden is resolved when the receipt appears", async () => {
    const p = proc();
    const id = heartbeat(p, "late-receipt");
    for (const method of ["eth_getTransactionReceipt", "eth_getTransactionByHash"]) {
      chain.rules.push({ method, action: "null-result", times: Infinity });
    }
    try {
      expect(await run(p, id, ["CONFLICT"], 20)).toBe("CONFLICT");
      expect(p.engine.halted()).toMatch(/CONFLICT/);
    } finally {
      chain.rules.length = 0;
    }
    await p.engine.tick();
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(p.journal.intent(id)?.state);
    expect(p.journal.attempts(id).filter((a) => a.state === "MINED")).toHaveLength(1);
    // the halt stays until an operator has looked: a conflict was declared, and that is worth a look
    expect(p.engine.halted()).toMatch(/CONFLICT/);
  });

  it("F9: a transaction sent with the agent key outside the journal halts the engine before it signs", async () => {
    const p = proc();
    const first = heartbeat(p, "own");
    expect(DONE).toContain(await run(p, first));
    const fees = await chain.client().public.estimateFeesPerGas();
    const foreign = await ACCOUNTS.agent.signTransaction({
      type: "eip1559",
      chainId: 177,
      nonce: await nonce(),
      to: ACCOUNTS.stranger.address,
      value: 1n,
      gas: 21_000n,
      maxFeePerGas: fees.maxFeePerGas * 3n,
      maxPriorityFeePerGas: 1n,
    });
    await chain.rpc("eth_sendRawTransaction", [foreign]);
    await chain.mine(1);
    const next = heartbeat(p, "after-foreign");
    for (let n = 0; n < 4; n++) await p.engine.tick();
    expect(p.engine.halted()).toMatch(/NONCE_CONFLICT/);
    expect(p.journal.intent(next)?.state).toBe("SIMULATED");
    expect(p.journal.attempts(next)).toHaveLength(0);
  });

  it("F10 and the fee cap: only the risk kernel's approvals are taken, and no ceiling above the cap (2 HSK)", () => {
    const key = new Uint8Array(32).fill(9);
    const p = proc(tempJournalPath(), key);
    const body = { terms: { kind: "heartbeat" } as const, feeCeilingWei: CEILING, deadlineUnix: FAR };
    expect(() => p.engine.submit({ approvalId: approvalId("forged"), ...body })).toThrow(/TERMS_MISMATCH/);
    const signed = approvalIdFor(key, chain.wiring(), body);
    expect(() => p.engine.submit({ approvalId: signed, ...body, feeCeilingWei: CEILING + 1n })).toThrow(
      /TERMS_MISMATCH/,
    );
    expect(p.engine.submit({ approvalId: signed, ...body }).state).toBe("PLANNED");
    const open = proc();
    expect(() =>
      open.engine.submit({ approvalId: approvalId("too-dear"), ...body, feeCeilingWei: MAX_FEE_CEILING_WEI + 1n }),
    ).toThrow(/fee ceiling/);
    expect(() => open.engine.submit({ approvalId: approvalId("cancel"), ...body, terms: { kind: "cancel" } })).toThrow(
      /requestCancel/,
    );
  });

  it("F7: a donation to the vault in the same block as its swap does not halt the engine", async () => {
    const p = proc();
    const s = await swap(p, "donation", 3_000_000n);
    await chain.automine(false);
    try {
      for (let n = 0; n < 6 && p.journal.attempts(s.id).length === 0; n++) await p.engine.tick();
      expect(p.journal.attempts(s.id)).toHaveLength(1);
      // the owner sends the vault one USDT in the same block
      const gift = encodeFunctionData({
        abi: parseAbi(["function transfer(address,uint256) returns (bool)"]),
        functionName: "transfer",
        args: [chain.vault, 1_000_000n],
      });
      const giftHash = await chain.send("owner", USDT, gift);
      await chain.mine(1);
      await chain.automine(true);
      expect(DONE).toContain(await run(p, s.id));
      const fill = p.journal.fill(s.id);
      expect(fill?.verdict).toBe("CONFIRMED");
      expect(BigInt(fill?.amount_in ?? "0")).toBe(s.amountIn);
      const swapReceipt = await chain.client().public.getTransactionReceipt({ hash: fill?.tx_hash as Hex });
      const giftReceipt = await chain.client().public.getTransactionReceipt({ hash: giftHash });
      expect(giftReceipt.blockNumber).toBe(swapReceipt.blockNumber);
      expect(p.engine.halted()).toBeUndefined();
    } finally {
      await chain.automine(true);
    }
  });

  it("F6: a reorg drops the swap's fill; it is booked again from the new inclusion, once", async () => {
    await chain.warp(660); // the vault's cooldown after the swap above
    const p = proc();
    const s = await swap(p, "reorg-fill", 2_000_000n);
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(await run(p, s.id, ["INCLUDED", "SAFE", "FINAL"]));
    const first = p.journal.fill(s.id);
    expect(first).toBeDefined();
    // three blocks deep: the inclusion block itself is replaced
    await chain.rpc("anvil_reorg", [3, []]);
    await p.engine.tick();
    expect(p.journal.eventsSince(0).some((e) => e.type === "fill.orphaned")).toBe(true);
    expect(DONE).toContain(await run(p, s.id));
    const fills = p.journal.fills().filter((f) => f.intent_id === s.id);
    expect(fills).toHaveLength(1);
    const now = await chain.client().public.getTransactionReceipt({ hash: fills[0]?.tx_hash as Hex });
    expect(fills[0]?.block_hash).toBe(now.blockHash);
  });

  it("B7: a stop exit through stopOut is booked like a swap, from the vault's StopOut event", async () => {
    // the swaps above left a position; two hours without a heartbeat is the dead-man rule, which anyone may act on
    await chain.warp(7_300);
    await chain.refreshReference();
    const p = proc();
    const id = p.engine.submit({
      approvalId: approvalId("stop-exit"),
      terms: { kind: "stopOut", asset: WHSK, maxSliceIn: 10n ** 24n },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    }).intent_id;
    expect(DONE).toContain(await run(p, id));
    const fill = p.journal.fill(id);
    expect(fill?.verdict).toBe("CONFIRMED");
    expect(BigInt(fill?.amount_in ?? "0")).toBeGreaterThan(0n);
    expect(BigInt(fill?.amount_out ?? "0")).toBeGreaterThan(0n);
    expect(fill?.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("B7: a period root goes through the engine like any agent call, and the book holds it", async () => {
    const book = chain.wiring().book;
    const read = (fn: "anchorCount" | "lastRoot" | "lastAnchoredRecord") =>
      chain.client().public.readContract({ address: book, abi: decisionBookAbi, functionName: fn });
    const count = (await read("anchorCount")) as bigint;
    const from = count === 0n ? 0n : ((await read("lastAnchoredRecord")) as bigint) + 1n;
    const root = keccak256(new TextEncoder().encode("a ledger head")) as Hex;
    const p = proc();
    const id = p.engine.submit({
      approvalId: approvalId("anchor-1"),
      terms: { kind: "anchor", root, fromRecord: from, toRecord: from + 6n },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    }).intent_id;
    expect(DONE).toContain(await run(p, id));
    expect(await read("lastRoot")).toBe(root);
    expect(await read("anchorCount")).toBe(count + 1n);
    expect(p.journal.fill(id)).toBeUndefined();
    // a range that does not continue the last one is refused in simulation, and nothing is sent
    const gap = p.engine.submit({
      approvalId: approvalId("anchor-gap"),
      terms: { kind: "anchor", root, fromRecord: from + 9n, toRecord: from + 9n },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    }).intent_id;
    expect(await run(p, gap, ["REJECTED"])).toBe("REJECTED");
    expect(p.journal.intent(gap)?.state_reason).toMatch(/AnchorNotContiguous/);
    expect(p.journal.attempts(gap)).toHaveLength(0);
  });

  it("a chain that becomes shorter than the inclusion block: back to pending, and it lands once", async () => {
    const before = await nonce();
    const snapshot = await chain.rpc<Hex>("evm_snapshot");
    const p = proc();
    const id = heartbeat(p, "shorter");
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(await run(p, id, ["INCLUDED", "SAFE", "FINAL"]));
    const included = p.journal.canonicalInclusion(p.journal.intent(id)?.included_attempt_id ?? "");
    await chain.rpc("evm_revert", [snapshot]);
    const head = await chain.client().public.getBlockNumber();
    expect(head).toBeLessThan(BigInt(included?.block_number ?? 0));
    await p.engine.tick();
    expect(p.journal.intent(id)?.state).toBe("PENDING");
    expect(DONE).toContain(await run(p, id));
    expect(p.journal.attempts(id).filter((a) => a.state === "MINED")).toHaveLength(1);
    expect(await nonce()).toBe(before + 1);
  });
});
