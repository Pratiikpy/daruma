// Fault injection between every pair of steps (research/harvest/CHAIN_LAYER_SPEC.md 14.3), on a local fork with the
// real contracts. After every scenario the same invariants are checked against the chain and the journal: never more
// than one inclusion per intent, never a fill without a hash, the agent's nonce on chain equal to what the journal
// says was mined, and no second swap for one decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { Engine } from "../../src/engine/engine.js";
import { initialFees } from "../../src/engine/fees.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { DatabaseSync } from "node:sqlite";
import { ACCOUNTS, approvalId, Chain, tempJournalPath } from "./harness.js";

let chain: Chain;
const CEILING = 10n ** 18n;
const FAR = 4_000_000_000;
const DONE: readonly IntentState[] = ["INCLUDED", "SAFE", "FINAL", "CANCELLED"];

beforeAll(async () => {
  chain = await Chain.start(18602);
}, 900_000);

afterAll(() => chain?.stop());

class Crash extends Error {
  constructor(point: string) {
    super(`CRASH at ${point}`);
  }
}

interface Proc {
  engine: Engine;
  journal: Journal;
}

/** The lease of a stopped process runs out after its time; a test moves that moment to now. */
function expireLease(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("UPDATE lease SET expires_at = 0");
  db.close();
}

function proc(path: string, crashAt: string | null = null, owner = "gateway-1"): Proc {
  const journal = new Journal(path, "177:agent", owner);
  let armed = crashAt;
  const engine = new Engine({
    client: chain.client(),
    journal,
    wiring: chain.wiring(),
    signer: ACCOUNTS.agent,
    timings: { inclusionTimeoutBlocks: 2, dropTimeoutBlocks: 2, conflictConfirmBlocks: 2, maxRebroadcasts: 10 },
    crash: (p) => {
      if (armed === p) {
        armed = null;
        throw new Crash(p);
      }
    },
  });
  return { engine, journal };
}

async function run(
  p: Proc,
  id: string,
  until: readonly IntentState[] = DONE,
  passes = 40,
  mine = true,
): Promise<IntentState> {
  for (let n = 0; n < passes; n++) {
    await p.engine.tick();
    const s = p.journal.intent(id)?.state;
    if (s !== undefined && until.includes(s)) return s;
    if (mine) await chain.mine(1);
  }
  return p.journal.intent(id)?.state ?? "PLANNED";
}

/** Run until the crash fires, then "restart": a fresh process on the same journal. */
async function crashAndRestart(
  path: string,
  point: string,
  submit: (p: Proc) => string,
): Promise<{ id: string; after: Proc }> {
  const first = proc(path, point);
  let id = "";
  try {
    id = submit(first);
    for (let n = 0; n < 20; n++) {
      await first.engine.tick();
      await chain.mine(1);
    }
  } catch (error) {
    if (!(error instanceof Crash)) throw error;
  }
  first.journal.close();
  expireLease(path);
  const after = proc(path);
  if (id === "") id = submit(after);
  return { id, after };
}

async function agentNonce(): Promise<number> {
  return chain.client().public.getTransactionCount({ address: ACCOUNTS.agent.address, blockTag: "latest" });
}

/** The invariants, for every intent in a journal. */
async function invariants(j: Journal, nonceBefore: number): Promise<void> {
  const intents = j.intents();
  let mined = 0;
  for (const i of intents) {
    const attempts = j.attempts(i.intent_id);
    const m = attempts.filter((a) => a.state === "MINED");
    expect(m.length, `intent ${i.kind} mined more than once`).toBeLessThanOrEqual(1);
    mined += m.length;
  }
  for (const f of j.fills()) expect(f.tx_hash, "a fill without its hash").toMatch(/^0x[0-9a-f]{64}$/);
  expect(await agentNonce(), "the chain's nonce and the journal's mined count disagree").toBe(nonceBefore + mined);
}

function heartbeat(label: string) {
  return (p: Proc): string =>
    p.engine.submit({
      approvalId: approvalId(label),
      terms: { kind: "heartbeat" },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    }).intent_id;
}

describe("a crash between every pair of steps", () => {
  for (const point of ["K1", "K2", "K3", "K4", "K5", "K6"]) {
    it(`${point}: the restarted process ends with exactly one inclusion`, async () => {
      const before = await agentNonce();
      const path = tempJournalPath();
      const { id, after } = await crashAndRestart(path, point, heartbeat(`crash-${point}`));
      expect(DONE).toContain(await run(after, id));
      await invariants(after.journal, before);
      expect(after.journal.attempts(id).filter((a) => a.state === "MINED")).toHaveLength(1);
    });
  }

  it("K7: a crash before the fill is recorded: reconciliation runs again on restart, once", async () => {
    const setup = proc(tempJournalPath());
    const salt = ("0x" + "a7".repeat(32)) as Hex;
    const d = await chain.decision(4_000_000n, salt);
    const c = setup.engine.submit({
      approvalId: approvalId("k7-commit"),
      terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(setup, c.intent_id));
    const r = setup.engine.submit({
      approvalId: approvalId("k7-reveal"),
      terms: { kind: "reveal", id: d.trade.decisionId, note: d.note, salt, text: d.text },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(setup, r.intent_id));
    setup.journal.close();
    const before = await agentNonce();
    const path = tempJournalPath();
    const { id, after } = await crashAndRestart(
      path,
      "K7",
      (p) =>
        p.engine.submit({
          approvalId: approvalId("k7-swap"),
          terms: { kind: "swap", trade: d.trade },
          feeCeilingWei: CEILING,
          deadlineUnix: Number(d.trade.deadline),
        }).intent_id,
    );
    expect(DONE).toContain(await run(after, id));
    expect(after.journal.fill(id)?.verdict).toBe("CONFIRMED");
    await invariants(after.journal, before);
  });

  it("K8: a crash between SAFE and FINAL: finality resumes and the intent ends FINAL once", async () => {
    const before = await agentNonce();
    const path = tempJournalPath();
    const first = proc(path, "K8");
    const id = heartbeat("crash-K8")(first);
    try {
      for (let n = 0; n < 40; n++) {
        await first.engine.tick();
        await chain.mine(10);
      }
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
    }
    first.journal.close();
    expireLease(path);
    const after = proc(path);
    expect(await run(after, id, ["FINAL"], 40)).toBe("FINAL");
    await invariants(after.journal, before);
  });

  it("K9: a crash after a replacement is signed but before it is stored: it never leaves the process", async () => {
    await chain.automine(false);
    try {
      const before = await agentNonce();
      const path = tempJournalPath();
      const first = proc(path, "K9");
      const id = heartbeat("crash-K9")(first);
      for (let n = 0; n < 5; n++) await first.engine.tick();
      const sent = first.journal.attempts(id)[0];
      await chain.rpc("anvil_setNextBlockBaseFeePerGas", [`0x${(BigInt(sent?.max_fee_wei ?? "0") * 2n).toString(16)}`]);
      await chain.mine(1);
      try {
        for (let n = 0; n < 6; n++) {
          await first.engine.tick();
          await chain.mine(1);
        }
      } catch (error) {
        if (!(error instanceof Crash)) throw error;
      }
      // the crashed process signed a replacement and never stored it: only the first attempt is on disk
      expect(first.journal.attempts(id)).toHaveLength(1);
      first.journal.close();
      expireLease(path);
      const after = proc(path);
      await chain.automine(true);
      expect(DONE).toContain(await run(after, id));
      expect(after.journal.attempts(id).filter((x) => x.state === "MINED")).toHaveLength(1);
      await invariants(after.journal, before);
    } finally {
      await chain.automine(true);
    }
  });

  it("K10: a crash after a cancel is signed: either the cancel or the original is mined, never both", async () => {
    await chain.automine(false);
    try {
      const before = await agentNonce();
      const path = tempJournalPath();
      const head = await chain.client().public.getBlock();
      const first = proc(path, "K10");
      const id = first.engine.submit({
        approvalId: approvalId("k10"),
        terms: { kind: "heartbeat" },
        feeCeilingWei: CEILING,
        deadlineUnix: Number(head.timestamp) + 30,
      }).intent_id;
      // sent but not mined: then the deadline passes and the engine retires the nonce
      for (let n = 0; n < 5; n++) await first.engine.tick();
      const sent = first.journal.attempts(id)[0];
      if (sent) await chain.rpc("anvil_dropTransaction", [sent.tx_hash]);
      await chain.rpc("evm_increaseTime", [60]);
      await chain.mine(1);
      try {
        for (let n = 0; n < 10; n++) await first.engine.tick();
      } catch (error) {
        if (!(error instanceof Crash)) throw error;
      }
      first.journal.close();
      expireLease(path);
      const after = proc(path);
      await chain.automine(true);
      const end = await run(after, id);
      expect(["CANCELLED", "INCLUDED", "SAFE", "FINAL"]).toContain(end);
      await invariants(after.journal, before);
    } finally {
      await chain.automine(true);
    }
  });
});

describe("RPC faults", () => {
  it("Kairos defect 5: a send whose answer is lost is pending, not failed, and lands once", async () => {
    const before = await agentNonce();
    chain.rules.push({ method: "eth_sendRawTransaction", action: "fail-after", times: 1 });
    const p = proc(tempJournalPath());
    const id = heartbeat("send-lost")(p);
    expect(DONE).toContain(await run(p, id));
    expect(p.journal.attempts(id)).toHaveLength(1);
    await invariants(p.journal, before);
  });

  it("a send that never reached the node: the same bytes are sent again, and land once", async () => {
    const before = await agentNonce();
    chain.rules.push({ method: "eth_sendRawTransaction", action: "fail-before", times: 1 });
    const p = proc(tempJournalPath());
    const id = heartbeat("send-never")(p);
    expect(DONE).toContain(await run(p, id));
    expect(p.journal.attempts(id)).toHaveLength(1);
    expect((p.journal.attempts(id)[0]?.broadcast_count ?? 0) >= 2).toBe(true);
    await invariants(p.journal, before);
  });

  it("receipts hidden for a while: it stays pending, then is included once, never re-signed", async () => {
    const before = await agentNonce();
    chain.rules.push({ method: "eth_getTransactionReceipt", action: "null-result", times: 6 });
    const p = proc(tempJournalPath());
    const id = heartbeat("receipt-hidden")(p);
    expect(DONE).toContain(await run(p, id));
    expect(p.journal.attempts(id)).toHaveLength(1);
    await invariants(p.journal, before);
  });

  it("evicted from the mempool: the same bytes go again and land once", async () => {
    await chain.automine(false);
    try {
      const before = await agentNonce();
      const p = proc(tempJournalPath());
      const id = heartbeat("evicted")(p);
      for (let n = 0; n < 5; n++) await p.engine.tick();
      const a = p.journal.attempts(id)[0];
      expect(a).toBeDefined();
      await chain.rpc("anvil_dropTransaction", [a?.tx_hash]);
      for (let n = 0; n < 4; n++) {
        await chain.mine(1);
        await p.engine.tick();
      }
      await chain.automine(true);
      expect(DONE).toContain(await run(p, id));
      expect(p.journal.attempts(id).filter((x) => x.state === "MINED")).toHaveLength(1);
      await invariants(p.journal, before);
    } finally {
      await chain.automine(true);
    }
  });

  it("a base-fee spike: replaced with the same nonce at higher fees, within the ceiling; one inclusion", async () => {
    await chain.automine(false);
    try {
      const before = await agentNonce();
      const p = proc(tempJournalPath());
      const id = heartbeat("spike")(p);
      for (let n = 0; n < 5; n++) await p.engine.tick();
      const first = p.journal.attempts(id)[0];
      // the next blocks' base fee jumps far above the first attempt's cap
      await chain.rpc("anvil_setNextBlockBaseFeePerGas", [
        `0x${(BigInt(first?.max_fee_wei ?? "0") * 2n).toString(16)}`,
      ]);
      await chain.mine(1);
      for (let n = 0; n < 6; n++) {
        await p.engine.tick();
        await chain.mine(1);
      }
      await chain.automine(true);
      expect(DONE).toContain(await run(p, id));
      const attempts = p.journal.attempts(id);
      expect(attempts.length).toBeGreaterThan(1);
      for (const a of attempts) expect(BigInt(a.max_fee_wei) * BigInt(a.gas_limit)).toBeLessThanOrEqual(CEILING);
      expect(attempts.filter((a) => a.state === "MINED")).toHaveLength(1);
      await invariants(p.journal, before);
    } finally {
      await chain.automine(true);
    }
  });

  it("the original is mined after its replacement was sent: the replacement is superseded; one inclusion", async () => {
    await chain.automine(false);
    try {
      const before = await agentNonce();
      const p = proc(tempJournalPath());
      const id = heartbeat("original-wins")(p);
      for (let n = 0; n < 5; n++) await p.engine.tick();
      const original = p.journal.attempts(id)[0];
      await chain.rpc("anvil_setNextBlockBaseFeePerGas", [
        `0x${(BigInt(original?.max_fee_wei ?? "0") * 2n).toString(16)}`,
      ]);
      await chain.mine(1);
      for (let n = 0; n < 8; n++) {
        await p.engine.tick();
        // stop the moment the replacement is out, before any block could include it
        if (p.journal.attempts(id).length >= 2) break;
        await chain.mine(1);
      }
      const bump = p.journal.attempts(id)[1];
      expect(bump).toBeDefined();
      // the node forgets the replacement and the original comes back from elsewhere, and is mined
      await chain.rpc("anvil_dropTransaction", [bump?.tx_hash]);
      await chain.rpc("anvil_setNextBlockBaseFeePerGas", ["0x1"]);
      await chain.rpc("eth_sendRawTransaction", [original?.raw_tx]);
      await chain.automine(true);
      await chain.mine(1);
      expect(DONE).toContain(await run(p, id));
      const attempts = p.journal.attempts(id);
      expect(attempts.find((x) => x.seq === 0)?.state).toBe("MINED");
      expect(attempts.find((x) => x.seq === 1)?.state).toBe("SUPERSEDED");
      await invariants(p.journal, before);
    } finally {
      await chain.automine(true);
    }
  });

  it("the finalized tag cannot be read: the intent stays where it is, and nothing is marked FINAL", async () => {
    const before = await agentNonce();
    const p = proc(tempJournalPath());
    const id = heartbeat("no-finalized")(p);
    expect(["INCLUDED", "SAFE"]).toContain(await run(p, id, ["INCLUDED", "SAFE"]));
    chain.rules.push({ method: "eth_getBlockByNumber", action: "fail-before", times: 1_000 });
    for (let n = 0; n < 6; n++) {
      await chain.mine(20);
      await p.engine.tick().catch(() => {});
    }
    chain.rules.length = 0;
    expect(p.journal.intent(id)?.state).not.toBe("FINAL");
    expect(await run(p, id, ["FINAL"], 40)).toBe("FINAL");
    await invariants(p.journal, before);
  });

  it("Kairos defect 6: every fill carries the hash of the transaction that made it", async () => {
    // the swaps of this file (K7) and of the flow test are all booked with their hashes; the invariant checks every
    // fill in a journal; here a fresh swap is booked and its hash read back from the chain
    await chain.warp(660);
    const p = proc(tempJournalPath());
    const salt = ("0x" + "c6".repeat(32)) as Hex;
    const d = await chain.decision(2_000_000n, salt);
    const c = p.engine.submit({
      approvalId: approvalId("k6-commit"),
      terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(p, c.intent_id));
    const r = p.engine.submit({
      approvalId: approvalId("k6-reveal"),
      terms: { kind: "reveal", id: d.trade.decisionId, note: d.note, salt, text: d.text },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(p, r.intent_id));
    const s = p.engine.submit({
      approvalId: approvalId("k6-swap"),
      terms: { kind: "swap", trade: d.trade },
      feeCeilingWei: CEILING,
      deadlineUnix: Number(d.trade.deadline),
    });
    expect(DONE).toContain(await run(p, s.intent_id));
    const fill = p.journal.fill(s.intent_id);
    expect(fill?.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
    const receipt = await chain.client().public.getTransactionReceipt({ hash: fill?.tx_hash as Hex });
    expect(receipt.status).toBe("success");
    expect(receipt.to?.toLowerCase()).toBe(chain.vault.toLowerCase());
  });

  it("a fee the ceiling cannot pay: never sent above it; the intent waits", async () => {
    const p = proc(tempJournalPath());
    const id = p.engine.submit({
      approvalId: approvalId("too-dear"),
      terms: { kind: "heartbeat" },
      feeCeilingWei: 1000n,
      deadlineUnix: FAR,
    }).intent_id;
    for (let n = 0; n < 6; n++) await p.engine.tick();
    expect(p.journal.attempts(id)).toHaveLength(0);
    // it holds its nonce and waits: nothing above the ceiling ever leaves the process
    expect(p.journal.intent(id)?.state).toBe("NONCE_ASSIGNED");
    p.journal.close();
  });

  it("one pass reads the safe and finalized blocks once for all its intents, and no fee history unless it signs (F13)", async () => {
    const p = proc(tempJournalPath());
    const ids = ["f13-a", "f13-b", "f13-c"].map((label) => heartbeat(label)(p));
    const state = (id: string) => p.journal.intent(id)?.state;
    for (let n = 0; n < 20 && !ids.every((id) => state(id) === "INCLUDED"); n++) await p.engine.tick();
    expect(ids.map(state)).toEqual(["INCLUDED", "INCLUDED", "INCLUDED"]);
    chain.seen.length = 0;
    await p.engine.tick();
    const tag = (t: string) =>
      chain.seen.filter((r) => r.method === "eth_getBlockByNumber" && r.params[0] === t).length;
    // three intents followed to finality in one pass: the safe and finalized blocks once each, for all of them
    expect(tag("safe")).toBe(1);
    expect(tag("finalized")).toBe(1);
    // nothing was signed, so no fee history was read
    expect(chain.seen.filter((r) => r.method === "eth_feeHistory")).toHaveLength(0);
    // not yet final (nothing was mined), so they wait; a pass moments later reads no block of their own: each waiting
    // intent is looked at again only after FINALITY_RECHECK_MS
    expect(ids.map(state)).toEqual(["INCLUDED", "INCLUDED", "INCLUDED"]);
    chain.seen.length = 0;
    await p.engine.tick();
    const own = chain.seen.filter(
      (r) => r.method === "eth_getBlockByNumber" && typeof r.params[0] === "string" && /^0x/.test(r.params[0]),
    );
    expect(own).toHaveLength(0);
    // and once mined past them, they move on to final as before
    await chain.mine(80);
    for (let n = 0; n < 5 && !ids.every((id) => state(id) === "FINAL"); n++) await p.engine.tick();
    expect(ids.map(state)).toEqual(["FINAL", "FINAL", "FINAL"]);
    p.journal.close();
  });

  it("a first send over its ceiling retires the nonce at once, and the next call goes out behind it (F12)", async () => {
    const p = proc(tempJournalPath());
    // the fee cap the engine would use now, by its own rules: a ceiling that pays the 21,000-gas cancel but not the
    // heartbeat, whose gas limit is at least the 60,000 floor
    const pub = chain.client().public;
    const head = await pub.getBlock();
    const history = await pub.getFeeHistory({ blockCount: 10, blockNumber: head.number, rewardPercentiles: [50] });
    const next = history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? 0n;
    const tips = (history.reward ?? []).map((r) => r[0] ?? 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const cap = initialFees(next, tips[Math.floor(tips.length / 2)] ?? 0n).maxFeePerGas;
    const dear = p.engine.submit({
      approvalId: approvalId("over-ceiling"),
      terms: { kind: "heartbeat" },
      feeCeilingWei: 40_000n * cap,
      deadlineUnix: FAR,
    }).intent_id;
    expect(await run(p, dear, ["CANCELLED"])).toBe("CANCELLED");
    const [retire] = p.journal.attempts(dear);
    expect(retire?.is_cancel).toBe(1);
    const events = p.journal.db.prepare("SELECT type, payload FROM events").all();
    expect(events.some((e) => e.type === "fee.ceiling" && String(e.payload).includes(dear))).toBe(true);
    // the key's next call is not held behind it
    const after = heartbeat("after-the-retired-one")(p);
    expect(DONE).toContain(await run(p, after));
    p.journal.close();
  });

  it("a foreign transaction spends the nonce: CONFLICT, the engine halts, nothing is re-signed", async () => {
    await chain.automine(false);
    try {
      const p = proc(tempJournalPath());
      const id = heartbeat("foreign")(p);
      for (let n = 0; n < 5; n++) await p.engine.tick();
      const a = p.journal.attempts(id)[0];
      await chain.rpc("anvil_dropTransaction", [a?.tx_hash]);
      // someone with the agent key sends their own transaction with the same nonce
      const nonce = p.journal.intent(id)?.nonce ?? 0;
      const foreign = await ACCOUNTS.agent.signTransaction({
        type: "eip1559",
        chainId: 177,
        nonce,
        to: ACCOUNTS.stranger.address,
        value: 1n,
        gas: 21_000n,
        maxFeePerGas: 2_000_000_000_000n,
        maxPriorityFeePerGas: 1n,
      });
      await chain.rpc("eth_sendRawTransaction", [foreign]);
      await chain.mine(1);
      for (let n = 0; n < 6; n++) {
        await p.engine.tick();
        await chain.mine(1);
      }
      expect(p.journal.intent(id)?.state).toBe("CONFLICT");
      expect(p.engine.halted()).toMatch(/CONFLICT/);
      expect(p.journal.attempts(id)).toHaveLength(1);
      expect(() => heartbeat("after-halt")(p)).toThrow(/HALTED/);
    } finally {
      await chain.automine(true);
    }
  });

  it("a reorg removes the inclusion: back to pending, and it lands once in the new chain", async () => {
    for (const depth of [1, 3]) {
      const before = await agentNonce();
      const p = proc(tempJournalPath());
      const id = heartbeat(`reorg-${depth}`)(p);
      expect(["INCLUDED", "SAFE", "FINAL"]).toContain(await run(p, id, ["INCLUDED", "SAFE", "FINAL"]));
      await chain.rpc("anvil_reorg", [depth, []]);
      await p.engine.tick();
      expect(["PENDING", "INCLUDED", "SAFE"]).toContain(p.journal.intent(id)?.state);
      expect(DONE).toContain(await run(p, id));
      expect(p.journal.attempts(id).filter((x) => x.state === "MINED")).toHaveLength(1);
      await invariants(p.journal, before);
    }
  });

  it("a storm of 429s: passes fail, states hold, and it lands once afterwards", async () => {
    const before = await agentNonce();
    const p = proc(tempJournalPath());
    const id = heartbeat("storm")(p);
    await p.engine.tick();
    for (const method of [
      "eth_blockNumber",
      "eth_getBlockByNumber",
      "eth_feeHistory",
      "eth_getTransactionCount",
      "eth_getTransactionReceipt",
    ]) {
      chain.rules.push({ method, action: "status-429", times: 5 });
    }
    for (let n = 0; n < 5; n++) await p.engine.tick().catch(() => {});
    chain.rules.length = 0;
    expect(DONE).toContain(await run(p, id));
    expect(p.journal.attempts(id).filter((x) => x.state === "MINED")).toHaveLength(1);
    await invariants(p.journal, before);
  });

  it("a second process for the same key cannot write", async () => {
    const path = tempJournalPath();
    const one = proc(path, null, "gateway-1");
    heartbeat("lease-a")(one);
    const two = proc(path, null, "gateway-2");
    await expect(two.engine.tick()).rejects.toThrow(/LEASE_NOT_HELD/);
    expect(() => heartbeat("lease-b")(two)).toThrow(/LEASE_NOT_HELD/);
    expect(DONE).toContain(await run(one, one.journal.intents()[0]?.intent_id ?? ""));
  });

  it("a swap past its deadline while pending is retired by a self-transfer: the swap never executes", async () => {
    // the vault's ten-minute cooldown after the earlier swap in this file
    await chain.warp(660);
    const setup = proc(tempJournalPath());
    const salt = ("0x" + "d1".repeat(32)) as Hex;
    const d = await chain.decision(3_000_000n, salt);
    const c = setup.engine.submit({
      approvalId: approvalId("dl-commit"),
      terms: { kind: "commit", commitHash: d.commitHash, executionHash: d.executionHash },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(setup, c.intent_id));
    const r = setup.engine.submit({
      approvalId: approvalId("dl-reveal"),
      terms: { kind: "reveal", id: d.trade.decisionId, note: d.note, salt, text: d.text },
      feeCeilingWei: CEILING,
      deadlineUnix: FAR,
    });
    expect(DONE).toContain(await run(setup, r.intent_id));
    await chain.automine(false);
    try {
      const id = setup.engine.submit({
        approvalId: approvalId("dl-swap"),
        terms: { kind: "swap", trade: d.trade },
        feeCeilingWei: CEILING,
        deadlineUnix: Number(d.trade.deadline),
      }).intent_id;
      for (let n = 0; n < 5; n++) await setup.engine.tick();
      const a = setup.journal.attempts(id)[0];
      if (a === undefined) {
        throw new Error(
          `no attempt: ${setup.journal
            .eventsSince(0)
            .slice(-6)
            .map((e) => e.payload.slice(0, 200))
            .join(" | ")}`,
        );
      }
      await chain.rpc("anvil_dropTransaction", [a.tx_hash]);
      await chain.rpc("evm_increaseTime", [200]);
      await chain.mine(1);
      await chain.automine(true);
      expect(await run(setup, id)).toBe("CANCELLED");
      expect(setup.journal.fill(id)).toBeUndefined();
    } finally {
      await chain.automine(true);
    }
  });
});
