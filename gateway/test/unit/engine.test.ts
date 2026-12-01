import { describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  encodeErrorResult,
  getAddress,
  keccak256,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type { ChainClient } from "../../src/chain/client.js";
import { reconcileFill } from "../../src/engine/fills.js";
import { decisionBookAbi, mandateVaultAbi } from "@daruma/abi";
import {
  AGENT_KINDS,
  buildCall,
  KEEPER_KINDS,
  termsFromJson,
  termsToJson,
  verifyBeforeSigning,
  type Terms,
  type Wiring,
} from "../../src/engine/calls.js";
import { bumpOne, bumpedFees, FeeCeilingError, gasLimitFor, initialFees, underpriced } from "../../src/engine/fees.js";
import { Journal } from "../../src/engine/journal.js";
import { approvalBody, approvalIdFor, canonicalJson, revertReason } from "../../src/engine/engine.js";
import { termsFromRequest } from "../../src/http/intents.js";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaseCheck } from "../../src/service.js";

const W: Wiring = {
  chainId: 177,
  agent: getAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"),
  vault: getAddress("0x1111111111111111111111111111111111111111"),
  book: getAddress("0x2222222222222222222222222222222222222222"),
};
const POOL = getAddress("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
const swap: Terms = {
  kind: "swap",
  trade: { pool: POOL, buy: true, amountIn: 5_000_000n, minOut: 123n, deadline: 1_900_000_000n, decisionId: 7n },
};

function req(t: Terms, over: Partial<Parameters<typeof verifyBeforeSigning>[2]> = {}) {
  const c = buildCall(W, t);
  return {
    chainId: 177,
    from: W.agent,
    to: c.to,
    data: c.data,
    value: 0n,
    gas: 200_000n,
    maxFeePerGas: 1_000_000_000_000n,
    maxPriorityFeePerGas: 1n,
    ...over,
  };
}

describe("fees", () => {
  it("covers six blocks of base-fee growth plus a bounded tip", () => {
    const f = initialFees(500_000_000_000n, 0n);
    expect(f.maxPriorityFeePerGas).toBe(1n);
    expect(f.maxFeePerGas).toBe(1_013_643_264_774n);
  });

  it("raises each replacement fee by at least 10% and 1 wei, and the bump percentage", () => {
    expect(bumpOne(100n, 15)).toBe(115n);
    expect(bumpOne(100n, 5)).toBe(111n);
    expect(bumpOne(1n, 15)).toBe(2n);
    for (let f = 1n; f < 5_000n; f += 37n) expect(bumpOne(f, 15) > (f * 110n) / 100n).toBe(true);
  });

  it("never replaces above the ceiling, and never lowers a fee", () => {
    const prev = { maxFeePerGas: 1_000n, maxPriorityFeePerGas: 10n };
    const next = bumpedFees(prev, { maxFeePerGas: 500n, maxPriorityFeePerGas: 5n }, 100n, 1_000_000n);
    expect(next.maxFeePerGas >= 1_150n && next.maxPriorityFeePerGas >= 12n).toBe(true);
    expect(() => bumpedFees(prev, prev, 100n, 100_000n)).toThrow(FeeCeilingError);
  });

  it("gives the gas estimate headroom and a floor", () => {
    expect(gasLimitFor(100_000n)).toBe(125_000n);
    expect(gasLimitFor(1n)).toBe(60_000n);
  });

  it("knows a priced-out transaction", () => {
    expect(underpriced({ maxFeePerGas: 100n, maxPriorityFeePerGas: 1n }, 200n, 1n)).toBe(true);
    expect(underpriced({ maxFeePerGas: 300n, maxPriorityFeePerGas: 1n }, 200n, 1n)).toBe(false);
  });
});

describe("the check before signing", () => {
  it("passes exactly what was approved", () => {
    expect(() => verifyBeforeSigning(W, swap, req(swap), 10n ** 18n)).not.toThrow();
    expect(() =>
      verifyBeforeSigning(W, { kind: "cancel" }, req({ kind: "cancel" }, { gas: 21_000n }), 10n ** 18n),
    ).not.toThrow();
  });

  it("refuses every change to a field of the swap", () => {
    if (swap.kind !== "swap") throw new Error("swap");
    const mutations: Partial<typeof swap.trade>[] = [
      { pool: getAddress("0xb92b79ed6b370D5cFee2E14B1D0983C258304C16") },
      { buy: false },
      { amountIn: 5_000_001n },
      { minOut: 122n },
      { deadline: 1_900_000_001n },
      { decisionId: 8n },
    ];
    for (const m of mutations) {
      const signed: Terms = { kind: "swap", trade: { ...swap.trade, ...m } };
      expect(
        () => verifyBeforeSigning(W, swap, req(signed), 10n ** 18n),
        JSON.stringify(m, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      ).toThrow(/TERMS_MISMATCH/);
    }
  });

  it("refuses another chain, sender, target, value, a fee above the ceiling, and calldata it cannot read", () => {
    const ok = req(swap);
    const cases = [
      { chainId: 133 },
      { from: getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8") },
      { to: W.book },
      { value: 1n },
      { maxFeePerGas: 10n ** 15n },
      { maxPriorityFeePerGas: 2n * ok.maxFeePerGas },
      { data: "0xdeadbeef" as Hex },
      { data: buildCall(W, { kind: "heartbeat" }).data },
    ];
    for (const c of cases)
      expect(
        () => verifyBeforeSigning(W, swap, { ...ok, ...c }, 10n ** 18n),
        JSON.stringify(c, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      ).toThrow(/TERMS_MISMATCH/);
  });

  it("refuses a swap without a minimum out", () => {
    if (swap.kind !== "swap") throw new Error("swap");
    const zero: Terms = { kind: "swap", trade: { ...swap.trade, minOut: 0n } };
    expect(() => verifyBeforeSigning(W, zero, req(zero), 10n ** 18n)).toThrow(/minimum out/);
  });

  it("refuses a rule's fill without a size or a minimum out, and encodes one as the vault's swapByRule (HUMAN 14)", () => {
    const rule = {
      pool: W.vault,
      buy: true,
      limitTick: -42_000,
      total: 20_000_000n,
      maxPerFill: 10_000_000n,
      minInterval: 0,
      expiry: 1_900_000_000n,
      salt: 7n,
    };
    const sig = `0x${"ab".repeat(65)}` as const;
    const good: Terms = { kind: "ruleFill", rule, signature: sig, amountIn: 5_000_000n, minOut: 1n, deadline: 1n };
    expect(() => verifyBeforeSigning(W, good, req(good), 10n ** 18n)).not.toThrow();
    expect(buildCall(W, good).to).toBe(W.vault);
    for (const bad of [
      { ...good, minOut: 0n },
      { ...good, amountIn: 0n },
    ] as Terms[])
      expect(() => verifyBeforeSigning(W, bad, req(bad), 10n ** 18n)).toThrow(/size and a minimum out/);
    // terms survive the journal exactly, signature and all
    expect(termsFromJson(termsToJson(good))).toEqual(good);
  });

  it("keeps terms exact through the journal, and a text that looks like a number stays text", () => {
    expect(termsFromJson(termsToJson(swap))).toEqual(swap);
    const reveal: Terms = {
      kind: "reveal",
      id: 3n,
      note: { pool: POOL, above: true, levelTick: 10, probBps: 6000, horizon: 3600, trade: true },
      salt: `0x${"11".repeat(32)}`,
      text: "42n",
    };
    expect(termsFromJson(termsToJson(reveal))).toEqual(reveal);
  });

  it("names a contract error from revert data, nested as viem nests it", () => {
    const data = encodeErrorResult({ abi: decisionBookAbi, errorName: "UnknownDecision", args: [7n] });
    const err = Object.assign(new Error("call failed"), {
      cause: Object.assign(new Error("execution reverted"), { data }),
    });
    expect(revertReason(err)).toBe("UnknownDecision(7)");
    const vault = encodeErrorResult({ abi: mandateVaultAbi, errorName: "Cooldown", args: [123n] });
    expect(revertReason(Object.assign(new Error("x"), { data: vault }))).toBe("Cooldown(123)");
    expect(revertReason(new Error("fetch failed"))).toBeNull();
  });
});

describe("the journal", () => {
  const path = () => join(mkdtempSync(join(tmpdir(), "daruma-journal-")), "j.sqlite");
  const intent = (id: string, body = "b") => ({
    intent_id: id,
    approval_id: `a-${id}`,
    body_hash: body,
    kind: "heartbeat",
    chain_id: 177,
    from_addr: W.agent,
    to_addr: W.vault,
    data: "0x",
    value_wei: "0",
    terms_json: "{}",
    fee_ceiling_wei: "1",
    deadline_unix: 1,
  });

  it("refuses writes without the lease, and fences out an older holder", () => {
    let now = 1_000;
    const p = path();
    const one = new Journal(p, "177:agent", "one", () => now);
    expect(() => one.insertIntent(intent("x"))).toThrow(/LEASE_NOT_HELD/);
    expect(one.acquireLease(100)).toBe(1);
    one.insertIntent(intent("x"));
    const two = new Journal(p, "177:agent", "two", () => now);
    expect(two.acquireLease(100)).toBeNull();
    now += 200;
    expect(two.acquireLease(100)).toBe(2);
    expect(() => one.insertIntent(intent("y"))).toThrow(/LEASE_NOT_HELD/);
    two.insertIntent(intent("y"));
  });

  it("a restarted process with the same name still waits for the old lease to expire", () => {
    let now = 1_000;
    const p = path();
    const first = new Journal(p, "177:agent", "same-name", () => now);
    expect(first.acquireLease(100)).toBe(1);
    const restarted = new Journal(p, "177:agent", "same-name", () => now);
    expect(restarted.acquireLease(100)).toBeNull();
    now += 200;
    expect(restarted.acquireLease(100)).toBe(2);
    expect(() => first.insertIntent(intent("z"))).toThrow(/LEASE_NOT_HELD/);
  });

  it("says who holds the lease and until when, and a clean stop lets the next process in at once (X10)", () => {
    let now = 1_000;
    const p = path();
    const first = new Journal(p, "177:keeper", "first", () => now);
    expect(first.leaseHolder()).toEqual({ holder: "none", expiresAt: null });
    expect(first.acquireLease(15_000)).toBe(1);
    expect(first.leaseHolder()).toEqual({ holder: "self", expiresAt: 16_000 });
    const next = new Journal(p, "177:keeper", "next", () => now);
    expect(next.acquireLease(15_000)).toBeNull();
    expect(next.leaseHolder()).toEqual({ holder: "other", expiresAt: 16_000 });
    first.releaseLease();
    expect(next.acquireLease(15_000)).toBe(2);
    expect(() => first.insertIntent(intent("after"))).toThrow(/LEASE_NOT_HELD/);
    now += 1;
    next.insertIntent(intent("after"));
  });

  it("readiness names a lease another process still holds, and until when (X10)", () => {
    expect(leaseCheck("keeper", { held: true, expiresAt: null })).toEqual({
      name: "lease:keeper",
      ok: true,
      detail: "this process holds the keeper key's lease",
    });
    expect(leaseCheck("agent", { held: false, expiresAt: Date.UTC(2026, 10, 29, 12, 0, 15) })).toEqual({
      name: "lease:agent",
      ok: false,
      detail:
        "another process holds the agent key's lease until 2026-11-29T12:00:15.000Z; this gateway sends once it expires",
    });
  });

  it("a state change from a state the intent has left is refused, and writes nothing (F1)", () => {
    const j = new Journal(path(), "177:agent", "one");
    j.acquireLease(10_000);
    j.insertIntent(intent("x"));
    j.transition("x", "PLANNED", "REJECTED", "cancelled on request");
    // a pass that read the intent as PLANNED before the cancel tries to advance it
    expect(() => j.transition("x", "PLANNED", "VERIFIED", "terms match")).toThrow(/STALE_STATE/);
    expect(j.intent("x")?.state).toBe("REJECTED");
    expect(j.transitions("x").map((t) => t.to_state)).toEqual(["PLANNED", "REJECTED"]);
  });

  it("stores an attempt and the intent's move in one write: if the move is stale, neither happens (F3)", () => {
    const j = new Journal(path(), "177:agent", "one");
    j.acquireLease(10_000);
    j.insertIntent(intent("x"));
    j.transition("x", "PLANNED", "NONCE_ASSIGNED", "n", {}, { nonce: 1 });
    const attempt = {
      attempt_id: "x:0",
      intent_id: "x",
      seq: 0,
      tx_hash: "0xaa",
      raw_tx: "0x01",
      max_fee_wei: "1",
      max_priority_wei: "1",
      gas_limit: 21_000,
      is_cancel: 0,
    };
    expect(() => j.insertAttempt(attempt, { expected: "SIMULATED", to: "SIGNED", reason: "signed" })).toThrow(
      /STALE_STATE/,
    );
    expect(j.attempts("x")).toHaveLength(0);
    j.insertAttempt(attempt, { expected: "NONCE_ASSIGNED", to: "SIGNED", reason: "signed" });
    expect(j.attempts("x")).toHaveLength(1);
    expect(j.intent("x")?.state).toBe("SIGNED");
  });

  it("returns the same intent for the same approval and body; refuses another body", () => {
    const j = new Journal(path(), "177:agent", "one");
    j.acquireLease(10_000);
    const a = j.insertIntent(intent("x", "same"));
    expect(a.created).toBe(true);
    const b = j.insertIntent(intent("x", "same"));
    expect(b.created).toBe(false);
    expect(() => j.insertIntent(intent("x", "other"))).toThrow(/IDEMPOTENCY_CONFLICT/);
  });

  it("never gives two intents one nonce, and never changes a held nonce", () => {
    const j = new Journal(path(), "177:agent", "one");
    j.acquireLease(10_000);
    j.insertIntent(intent("x"));
    j.insertIntent(intent("y"));
    j.transition("x", "PLANNED", "NONCE_ASSIGNED", "n", {}, { nonce: 5 });
    expect(() => j.transition("y", "PLANNED", "NONCE_ASSIGNED", "n", {}, { nonce: 5 })).toThrow();
    expect(() => j.transition("x", "NONCE_ASSIGNED", "SIGNED", "n", {}, { nonce: 6 })).toThrow(/already holds nonce 5/);
    expect(j.highestNonce(177, W.agent)).toBe(5);
  });

  it("records every transition in order, and as an event", () => {
    const j = new Journal(path(), "177:agent", "one");
    j.acquireLease(10_000);
    j.insertIntent(intent("x"));
    j.transition("x", "PLANNED", "VERIFIED", "ok");
    j.transition("x", "VERIFIED", "SIMULATED", "ok");
    expect(j.transitions("x").map((t) => t.to_state)).toEqual(["PLANNED", "VERIFIED", "SIMULATED"]);
    expect(j.eventsSince(0).filter((e) => e.type === "intent.state")).toHaveLength(3);
  });
});

describe("approvals", () => {
  it("an approval id is the kernel's signature over chain, vault, agent, terms, fee ceiling and deadline (F10)", () => {
    const key = new Uint8Array(32).fill(7);
    const body = { terms: swap, feeCeilingWei: 10n ** 17n, deadlineUnix: 1_900_000_000 };
    const one = { chainId: 177, vault: W.vault, agent: W.agent };
    const id = approvalIdFor(key, one, body);
    expect(id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(approvalIdFor(key, one, body)).toBe(id);
    expect(approvalIdFor(key, { ...one, chainId: 133 }, body)).not.toBe(id);
    expect(approvalIdFor(key, { ...one, vault: W.agent }, body)).not.toBe(id);
    expect(approvalIdFor(key, { ...one, agent: W.vault }, body)).not.toBe(id);
    expect(approvalIdFor(key, one, { ...body, feeCeilingWei: 10n ** 17n + 1n })).not.toBe(id);
    expect(approvalIdFor(new Uint8Array(32).fill(8), one, body)).not.toBe(id);
  });
});

describe("approvals the risk kernel mints", () => {
  // written by core/scripts/approval_vectors.py with the kernel's own minter
  const file = new URL("../../../core/tests/vectors/approvals.json", import.meta.url);
  const vectors = JSON.parse(readFileSync(file, "utf8")) as {
    key: string;
    chainId: number;
    vault: Address;
    agent: Address;
    request: {
      approvalId: Hex;
      terms: Parameters<typeof termsFromRequest>[0];
      feeCeilingWei: string;
      deadlineUnix: number;
    };
    body: string;
    approvalId: Hex;
  }[];

  it("has a vector for every kind of call the kernel approves", () => {
    expect(new Set(vectors.map((v) => v.request.terms.kind))).toEqual(
      new Set([
        "heartbeat",
        "commit",
        "reveal",
        "settle",
        "swap",
        "arb",
        "pauseEntries",
        "tighten",
        "stopOut",
        "checkpoint",
        "anchor",
        "refUpdate",
        "settleUnrevealed",
      ]),
    );
  });

  it("computes the kernel's body and id for each, through the gateway's own request conversion", () => {
    for (const v of vectors) {
      const approval = {
        terms: termsFromRequest(v.request.terms),
        feeCeilingWei: BigInt(v.request.feeCeilingWei),
        deadlineUnix: v.request.deadlineUnix,
      };
      const w = { chainId: v.chainId, vault: v.vault, agent: v.agent };
      expect(approvalBody(w, approval)).toBe(v.body);
      expect(approvalIdFor(Buffer.from(v.key, "hex"), w, approval)).toBe(v.approvalId);
    }
  });
});

describe("the calls a protective exit and a new day need", () => {
  it("builds stopOut and checkpoint for the vault, and verifies them before signing", () => {
    const stop = { kind: "stopOut", asset: W.agent, maxSliceIn: 10n ** 21n } as const;
    const call = buildCall(W, stop);
    expect(call.to).toBe(W.vault);
    const req = {
      chainId: W.chainId,
      from: W.agent,
      to: call.to,
      data: call.data,
      value: 0n,
      gas: 300_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    };
    expect(() => verifyBeforeSigning(W, stop, req, 10n ** 18n)).not.toThrow();
    expect(() => verifyBeforeSigning(W, { ...stop, maxSliceIn: 1n }, req, 10n ** 18n)).toThrow(/TERMS_MISMATCH/);
    const zero = { ...stop, maxSliceIn: 0n };
    expect(() => verifyBeforeSigning(W, zero, { ...req, data: buildCall(W, zero).data }, 10n ** 18n)).toThrow(
      /positive slice/,
    );
    const day = buildCall(W, { kind: "checkpoint" });
    expect(day.to).toBe(W.vault);
    expect(() => verifyBeforeSigning(W, { kind: "checkpoint" }, { ...req, data: day.data }, 10n ** 18n)).not.toThrow();
  });

  it("refuses a lone surrogate, and lowercases only the hex fields", () => {
    expect(() => canonicalJson({ text: `lone ${String.fromCharCode(0xd800)}` })).toThrow(/surrogate/);
    expect(canonicalJson({ text: "0xAB\n", salt: "0xAB" })).toBe(JSON.stringify({ salt: "0xab", text: "0xAB\n" }));
  });
});

describe("a stop exit's fill", () => {
  it("is DISAGREED when the receipt has the transfers but no StopOut event from the agent", async () => {
    const asset = getAddress(`0x${"aa".repeat(20)}`);
    const quote = getAddress(`0x${"bb".repeat(20)}`);
    const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
    const transfer = (token: Address, from: Address, to: Address, value: bigint) => ({
      address: token,
      topics: [keccak256(new TextEncoder().encode("Transfer(address,address,uint256)")), pad(from), pad(to)] as [
        Hex,
        ...Hex[],
      ],
      data: pad(`0x${value.toString(16)}`),
    });
    const pool = getAddress(`0x${"cc".repeat(20)}`);
    const receipt = {
      blockNumber: 100n,
      transactionHash: `0x${"dd".repeat(32)}`,
      logs: [transfer(asset, W.vault, pool, 5n * 10n ** 18n), transfer(quote, pool, W.vault, 400_000n)],
    } as unknown as TransactionReceipt;
    const client = {
      public: {
        readContract: async (q: { functionName: string }) => (q.functionName === "QUOTE" ? quote : 0n),
        getLogs: async () => [],
      },
    } as unknown as ChainClient;
    const fill = await reconcileFill(client, W, { kind: "stopOut", asset, maxSliceIn: 10n ** 24n }, receipt);
    expect(fill.verdict).toBe("DISAGREED");
    expect(fill.sources.traded).toBeNull();
    expect(fill.amountIn).toBe(5n * 10n ** 18n);
  });
});

describe("the reconcile call (PRD P10)", () => {
  const w = {
    chainId: 177,
    agent: "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE",
    vault: "0x58767CDFC12aA4B289f2cb330b35960058Db58fa",
    book: "0x7D0A905327634F0e48B88Bf44518f9C5Fff61684",
  } as const;
  const usdt = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029" as Address;
  it("calls the vault's reconcile for the token, and only the keeper's key may make it", () => {
    const call = buildCall(w, { kind: "reconcile", token: usdt });
    expect(call.to).toBe(w.vault);
    expect(decodeFunctionData({ abi: mandateVaultAbi, data: call.data })).toEqual({
      functionName: "reconcile",
      args: [usdt],
    });
    expect(KEEPER_KINDS.has("reconcile")).toBe(true);
    expect(AGENT_KINDS.has("reconcile")).toBe(false);
  });
  it("is accepted over HTTP with a checksummed token", () => {
    expect(termsFromRequest({ kind: "reconcile", token: usdt.toLowerCase() })).toEqual({
      kind: "reconcile",
      token: usdt,
    });
  });
});
