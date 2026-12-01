// The transaction engine: every agent transaction from approval to finality, one step per pass, every step recorded
// before the next is taken, so a crash anywhere resumes without a second transaction and without a fill that has no
// hash. The rules are research/harvest/CHAIN_LAYER_SPEC.md 8.2 to 8.6 and 9, fitted to Daruma's vault and book:
//
//   PLANNED -> VERIFIED -> SIMULATED -> NONCE_ASSIGNED -> SIGNED -> BROADCAST -> PENDING -> INCLUDED -> SAFE -> FINAL
//                                                                           \-> INCLUDED_REVERTED -> FINAL_REVERTED
//   side: REJECTED, EXPIRED_UNSENT (before a nonce), CANCELLING -> CANCELLED, UNKNOWN (never terminal),
//         CONFLICT (halts the engine; still resolved if a receipt of ours turns up)
//
// Every state change names the state it moves from and fails if another step moved the intent first, so a cancel and
// a pass can never undo each other. A broadcast transaction is never "failed" until its nonce is settled: that is the
// defect that made Kairos buy twice (research/harvest/own-kairos.md section 8, defect 5).
import { createHmac, timingSafeEqual } from "node:crypto";
import { decodeErrorResult, keccak256, type Address, type Hex, type LocalAccount, type TransactionReceipt } from "viem";
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import type { ChainClient } from "../chain/client.js";
import {
  AGENT_KINDS,
  buildCall,
  termsFromJson,
  termsToJson,
  checkTermsShape,
  verifyBeforeSigning,
  type Terms,
  type Wiring,
} from "./calls.js";
import {
  bumpedFees,
  DEFAULT_FEES,
  FeeCeilingError,
  gasLimitFor,
  initialFees,
  underpriced,
  type FeePolicy,
  type Fees,
} from "./fees.js";
import { hasFill, reconcileFill } from "./fills.js";
import { expectationFor, judgeSimulation, rpcSimulator, type Simulator, type VaultView } from "./preflight.js";
import {
  StaleStateError,
  TERMINAL,
  type AttemptRow,
  type IntentRow,
  type IntentState,
  type Journal,
} from "./journal.js";

export interface Approval {
  /** The risk kernel's approval id: the idempotency key, and, with an approval key, its signature over the terms. */
  readonly approvalId: Hex;
  readonly terms: Terms;
  /** The most the transaction may cost in wei, gas limit times fee cap. */
  readonly feeCeilingWei: bigint;
  /** Chain time (seconds) after which the intent must not be sent; a sent one is retired. */
  readonly deadlineUnix: number;
}

export interface EngineTimings {
  /** Blocks to wait for inclusion before a replacement is considered. */
  readonly inclusionTimeoutBlocks: number;
  /** Blocks a transaction may be missing from the mempool before its bytes are sent again. */
  readonly dropTimeoutBlocks: number;
  /** Blocks a consumed nonce may go without any trace of our transaction before it is a conflict. */
  readonly conflictConfirmBlocks: number;
  readonly maxRebroadcasts: number;
}

export const DEFAULT_TIMINGS: EngineTimings = Object.freeze({
  inclusionTimeoutBlocks: 3,
  dropTimeoutBlocks: 5,
  // a minute at HSK Chain's two-second blocks: long enough for a slow node to index our receipt
  conflictConfirmBlocks: 30,
  maxRebroadcasts: 10,
});

/** The most any approval may allow in fees: 1 HSK. A swap costs about 0.1 HSK at 500 gwei (E1 probe P3). */
/** The most any one approval's fee ceiling may be: 2 HSK, the same as the core's (`daruma_core.costs`), above the
 *  largest step's ceiling at mainnet's 500 gwei (F12). Each approval's own ceiling is sized for its kind. */
export const MAX_FEE_CEILING_WEI = 2n * 10n ** 18n;

export interface EngineDeps {
  readonly client: ChainClient;
  readonly journal: Journal;
  readonly wiring: Wiring;
  readonly signer: LocalAccount;
  readonly fees?: FeePolicy;
  readonly timings?: EngineTimings;
  /**
   * The key the risk kernel signs approvals with. When set, an approval id must be the HMAC of its own terms, so only
   * the kernel can approve and an approval cannot be reused for other terms. Production always sets it.
   */
  readonly approvalKey?: Uint8Array;
  readonly maxFeeCeilingWei?: bigint;
  /** The calls this engine's key may make (calls.ts AGENT_KINDS or KEEPER_KINDS); the agent's by default. */
  readonly kinds?: ReadonlySet<string>;
  /** Called at the named gaps between steps; a test throws here to stop the process (K1 to K10). */
  readonly crash?: (point: string) => void;
  readonly leaseMs?: number;
  /** Milliseconds now; the system clock unless a test moves time (the finality recheck, F13). */
  readonly clock?: () => number;
}

/** The text an approval id signs: chain, terms, fee ceiling and deadline. */
/**
 * The text an approval id signs: `{chainId, vault, agent, terms, feeCeilingWei, deadlineUnix}` as canonical JSON
 * (keys sorted, no whitespace, every number a decimal string, the hex fields in lower case). Naming the vault and the
 * agent means an approval for one vault cannot be spent on another, even under the same key. The risk kernel computes
 * the same bytes (core/src/daruma_core/kernel/approval.py); core/tests/vectors/approvals.json holds shared vectors.
 */
export function approvalBody(w: Pick<Wiring, "chainId" | "vault" | "agent">, a: Omit<Approval, "approvalId">): string {
  return canonicalJson({
    chainId: w.chainId,
    vault: w.vault,
    agent: w.agent,
    terms: a.terms,
    feeCeilingWei: a.feeCeilingWei,
    deadlineUnix: a.deadlineUnix,
  });
}

/** The fields holding addresses or hashes: written in lower case. Every other string, free text above all, as is. */
export const HEX_FIELDS: ReadonlySet<string> = new Set([
  "vault",
  "agent",
  "pool",
  "asset",
  "buyFactory",
  "sellFactory",
  "commitHash",
  "executionHash",
  "salt",
  "reason",
  "root",
  "signature",
]);

/** Keys in Python's order: by Unicode code point, not by UTF-16 code unit as JavaScript's `<` compares. */
function byCodePoint(x: string, y: string): number {
  const a = Array.from(x, (c) => c.codePointAt(0) as number);
  const b = Array.from(y, (c) => c.codePointAt(0) as number);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** Canonical JSON as the core writes it (core/src/daruma_core/hashing.py), for the values terms hold. */
export function canonicalJson(value: unknown, key = ""): string {
  if (typeof value === "bigint" || typeof value === "number") {
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new Error("only integers have a canonical form");
    return JSON.stringify(value.toString());
  }
  if (typeof value === "string") {
    if (!value.isWellFormed()) throw new Error("a lone surrogate has no canonical form");
    return JSON.stringify(HEX_FIELDS.has(key) ? value.toLowerCase() : value);
  }
  if (typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([x], [y]) => byCodePoint(x, y));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, k)}`).join(",")}}`;
  }
  throw new Error(`no canonical form for ${typeof value}`);
}

/** Whether two approval ids are equal, compared in constant time so the comparison leaks nothing of the right one. */
function sameId(expected: Hex, given: string): boolean {
  const a = Buffer.from(expected.slice(2), "hex");
  const b = Buffer.from(/^0x[0-9a-fA-F]{64}$/.test(given) ? given.slice(2) : "", "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The approval id the risk kernel mints for these terms with its key. */
export function approvalIdFor(
  key: Uint8Array,
  w: Pick<Wiring, "chainId" | "vault" | "agent">,
  a: Omit<Approval, "approvalId">,
): Hex {
  return `0x${createHmac("sha256", key).update(approvalBody(w, a)).digest("hex")}`;
}

/**
 * What one pass reads from the chain, each at most once and only when a step needs it (F13): the head always; the fee
 * history only for a pass that signs or judges a pending price; the safe and finalized blocks only for a pass that
 * follows an inclusion to finality. Every intent in the pass shares them.
 */
interface PassContext {
  readonly head: { number: bigint; hash: Hex; timestamp: bigint };
  fees(): Promise<{ readonly nextBaseFee: bigint; readonly medianTip: bigint }>;
  tags(): Promise<{ readonly safe: bigint; readonly finalized: bigint }>;
}

/** An intent only waiting for its block to become safe or final is looked at no more often than this (F13): testnet's
 *  safe tag trails about 400 blocks and finalized about 2,260, so a check every block spent three reads per intent
 *  every 2 s for over an hour. A reorg of an included fill is then seen within this long. */
export const FINALITY_RECHECK_MS = 30_000;

const SENT: ReadonlySet<IntentState> = new Set(["BROADCAST", "PENDING", "UNKNOWN", "CANCELLING"]);
const INCLUDED_STATES: ReadonlySet<IntentState> = new Set(["INCLUDED", "INCLUDED_REVERTED", "SAFE"]);
const BEFORE_NONCE: readonly IntentState[] = ["PLANNED", "VERIFIED", "SIMULATED"];

/**
 * Halts raised because the agent's key may be in someone else's hands: a nonce the journal never used, a foreign
 * transaction, records of one swap that disagree. A token can be stolen with the key, so these are not cleared over the
 * API: only an operator on the gateway's machine clears one (`src/clearHalt.ts`), after looking (F7 security review).
 */
export const SAFETY_HALT = /^(NONCE_CONFLICT|CONFLICT|DISAGREED):/;

export class Engine {
  private readonly fees: FeePolicy;
  private readonly timings: EngineTimings;
  /** Head numbers at which a consumed nonce was first seen with no trace of our transaction, per intent. */
  private readonly conflictSeenAt = new Map<string, bigint>();
  /** When each intent waiting for finality was last looked at, by this process's clock. */
  private readonly finalityCheckedAt = new Map<string, number>();

  private clock(): number {
    return this.d.clock?.() ?? Date.now();
  }

  /**
   * Whether this process may send with its key now: the lease is taken when it is free (this process is the one that
   * will send), and when another live process holds it, until when. A restarted gateway waits out its predecessor's
   * lease, so readiness must say so rather than accept intents it cannot send yet.
   */
  lease(): { readonly held: boolean; readonly expiresAt: number | null } {
    if (this.d.journal.acquireLease(this.d.leaseMs ?? 15_000) !== null) return { held: true, expiresAt: null };
    return { held: false, expiresAt: this.d.journal.leaseHolder().expiresAt };
  }

  /** Give the key's lease up on a clean stop. */
  release(): void {
    this.d.journal.releaseLease();
  }

  constructor(private readonly d: EngineDeps) {
    this.fees = d.fees ?? DEFAULT_FEES;
    this.timings = d.timings ?? DEFAULT_TIMINGS;
  }

  private crash(point: string): void {
    this.d.crash?.(point);
  }

  get journal(): Journal {
    return this.d.journal;
  }

  /** The chain this engine sends to, and the contracts and key it is wired to. */
  get chain(): ChainClient {
    return this.d.client;
  }

  get wiring(): Wiring {
    return this.d.wiring;
  }

  /** Whether new nonces are refused; and why. */
  halted(): string | undefined {
    return this.d.journal.flag("halted");
  }

  halt(reason: string): void {
    if (this.halted() === undefined) {
      this.d.journal.setFlag("halted", reason);
      this.d.journal.event("halt", { reason });
    }
  }

  /**
   * Whether a halt stops this kind of call. A halt for safety (a nonce conflict, a foreign transaction) stops
   * everything: the key may be compromised, and the vault's dead-man close is then what protects the funds. The
   * operator's halt (PRODUCT 7.5) keeps one thing going, the heartbeat, so positions the owner chose to keep are not
   * closed by the dead-man against that choice; every trade, commit and reveal stays stopped.
   */
  private haltStops(kind: string): boolean {
    const h = this.halted();
    if (h === undefined) return false;
    return !(h.startsWith("OPERATOR:") && kind === "heartbeat");
  }

  /** Whether the halt is one raised because the agent's key may be in someone else's hands. */
  safetyHalt(): boolean {
    return SAFETY_HALT.test(this.halted() ?? "");
  }

  /** Clearing a halt is an operator's explicit act, recorded. */
  clearHalt(by: string): void {
    this.d.journal.event("halt.cleared", { by, was: this.halted() ?? null });
    this.d.journal.clearFlag("halted");
  }

  // ------------------------------------------------------------------------------------------------ submit

  /** Record an approved intent. The same approval and body return the existing one; another body is refused. */
  submit(a: Approval): IntentRow {
    if (this.d.journal.acquireLease(this.d.leaseMs ?? 15_000) === null) {
      throw new Error("LEASE_NOT_HELD: another process holds this key");
    }
    if (this.haltStops(a.terms.kind)) throw new Error(`HALTED: ${this.halted() ?? ""}`);
    if (a.terms.kind === "cancel") throw new Error("INVALID_PARAMS: a cancel is asked for with requestCancel");
    if (!(this.d.kinds ?? AGENT_KINDS).has(a.terms.kind)) {
      throw new Error(`INVALID_PARAMS: this key may not make a ${a.terms.kind} call`);
    }
    const max = this.d.maxFeeCeilingWei ?? MAX_FEE_CEILING_WEI;
    if (a.feeCeilingWei <= 0n || a.feeCeilingWei > max) {
      throw new Error(`INVALID_PARAMS: the fee ceiling must be from 1 to ${max} wei`);
    }
    const w = this.d.wiring;
    if (a.terms.kind === "mandateWithSig") {
      // the owner's signature is the authority, and the vault checks it. The id is the hash of the whole call (the
      // mandate, the deadline and the signature), so the same signed call is one intent however often it is sent, and
      // a different body sent with the same signature cannot take the real one's place
      if (!sameId(keccak256(buildCall(w, a.terms).data), a.approvalId)) {
        throw new Error("TERMS_MISMATCH: an owner-signed call's id is the hash of its call data");
      }
    } else if (this.d.approvalKey !== undefined && !sameId(approvalIdFor(this.d.approvalKey, w, a), a.approvalId)) {
      throw new Error("TERMS_MISMATCH: the approval id is not the risk kernel's signature over these terms");
    }
    const call = buildCall(w, a.terms);
    const { intent } = this.d.journal.insertIntent({
      intent_id: keccak256(`0x${w.chainId.toString(16).padStart(8, "0")}${a.approvalId.slice(2)}`),
      approval_id: a.approvalId,
      body_hash: keccak256(new TextEncoder().encode(approvalBody(w, a))),
      kind: a.terms.kind,
      chain_id: w.chainId,
      from_addr: w.agent,
      to_addr: call.to,
      data: call.data,
      value_wei: "0",
      terms_json: termsToJson(a.terms),
      fee_ceiling_wei: a.feeCeilingWei.toString(),
      deadline_unix: a.deadlineUnix,
    });
    this.crash("K1");
    return intent;
  }

  /**
   * Ask for an intent to be stopped. Before it holds a nonce it is refused at once; once it holds one, its nonce is
   * retired with a self-transfer (the original may still win the race, and then it is handled as included). Safe
   * against a pass running at the same moment: whichever writes first wins, and the other sees it.
   */
  requestCancel(id: string): IntentRow {
    for (;;) {
      const i = this.d.journal.intent(id);
      if (i === undefined) throw new Error(`UNKNOWN_INTENT: ${id}`);
      if (TERMINAL.has(i.state) || INCLUDED_STATES.has(i.state) || i.state === "CONFLICT") {
        throw new Error(`ALREADY_SETTLED: the intent is ${i.state}`);
      }
      if (i.nonce === null) {
        try {
          return this.d.journal.transition(id, BEFORE_NONCE, "REJECTED", "cancelled on request before it was sent");
        } catch (error) {
          if (error instanceof StaleStateError) continue; // a pass gave it a nonce meanwhile: retire that instead
          throw error;
        }
      }
      this.d.journal.setFlag(`cancel:${id}`, "requested");
      this.d.journal.event("cancel.requested", { intentId: id });
      return i;
    }
  }

  // ------------------------------------------------------------------------------------------------ one pass

  /** One pass over every unsettled intent: advance each by what the chain now says. */
  /** Renew this process's lease, or stop: renewal succeeds only while no other process has taken it. */
  private holdLease(): void {
    if (this.d.journal.acquireLease(this.d.leaseMs ?? 15_000) === null)
      throw new Error("LEASE_NOT_HELD: another process holds this key");
  }

  async tick(): Promise<void> {
    const token = this.d.journal.acquireLease(this.d.leaseMs ?? 15_000);
    if (token === null) throw new Error("LEASE_NOT_HELD: another process holds this key");
    // nothing to advance, nothing to read: an idle engine costs the RPC nothing (Z7c; it read the head and the fee
    // history every pass, about 60 requests a minute for the two engines)
    const unsettled = this.d.journal.unsettled(this.d.wiring.chainId, this.d.wiring.agent);
    if (unsettled.length === 0) return;
    const ctx = await this.context();
    for (const listed of unsettled) {
      // the row is read again: a cancel or another step may have moved it while this pass waited on the chain
      const intent = this.d.journal.intent(listed.intent_id);
      if (intent === undefined) continue;
      try {
        // each intent's steps start with the lease renewed: a pass with slow reads would otherwise outlive it, and
        // every write after that would fail, pass after pass (found on testnet, 2026-12-01)
        this.holdLease();
        await this.advance(intent, ctx);
      } catch (error) {
        if (error instanceof Error && /LEASE_NOT_HELD|CRASH/.test(error.message)) throw error;
        if (error instanceof StaleStateError) {
          this.d.journal.event("engine.stale", { intentId: intent.intent_id, error: clean(error) });
          continue;
        }
        const fresh = this.d.journal.intent(intent.intent_id);
        if (fresh !== undefined && SENT.has(fresh.state) && fresh.state !== "UNKNOWN") {
          // a sent transaction whose fate this pass could not read stays unresolved, never failed
          try {
            this.d.journal.transition(fresh.intent_id, fresh.state, "UNKNOWN", "the chain could not be read", {
              error: clean(error),
            });
          } catch (inner) {
            if (!(inner instanceof StaleStateError)) throw inner;
          }
        } else {
          this.d.journal.event("engine.error", {
            intentId: intent.intent_id,
            state: fresh?.state ?? null,
            error: clean(error),
          });
        }
      }
    }
  }

  private async context(): Promise<PassContext> {
    const head = await this.d.client.head();
    const client = this.d.client;
    let fees: Promise<{ nextBaseFee: bigint; medianTip: bigint }> | undefined;
    let tags: Promise<{ safe: bigint; finalized: bigint }> | undefined;
    return {
      head,
      fees: () =>
        (fees ??= client.public
          .getFeeHistory({ blockCount: 10, blockNumber: head.number, rewardPercentiles: [50] })
          .then((history) => {
            const nextBaseFee = history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? 0n;
            const tips = (history.reward ?? []).map((r) => r[0] ?? 0n).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
            return { nextBaseFee, medianTip: tips[Math.floor(tips.length / 2)] ?? 0n };
          })),
      tags: () =>
        (tags ??= Promise.all([client.block("safe"), client.block("finalized")]).then(([safe, finalized]) => ({
          safe: safe.number,
          finalized: finalized.number,
        }))),
    };
  }

  private async advance(i: IntentRow, ctx: PassContext): Promise<void> {
    switch (i.state) {
      case "PLANNED":
        return this.verify(i, ctx);
      case "VERIFIED":
        return this.simulate(i, ctx);
      case "SIMULATED":
        return this.assignNonce(i, ctx);
      case "NONCE_ASSIGNED":
        return this.signFirst(i, ctx);
      case "SIGNED":
        return this.broadcastNewest(i, ctx);
      case "BROADCAST":
      case "PENDING":
      case "UNKNOWN":
      case "CANCELLING":
      case "CONFLICT":
        return this.resolve(i, ctx);
      case "INCLUDED":
      case "INCLUDED_REVERTED":
      case "SAFE":
        return this.finality(i, ctx);
      default:
        return;
    }
  }

  // ------------------------------------------------------------------------------------------------ before a nonce

  private expired(i: IntentRow, ctx: PassContext): boolean {
    if (BigInt(i.deadline_unix) > ctx.head.timestamp) return false;
    this.d.journal.transition(i.intent_id, i.state, "EXPIRED_UNSENT", "the deadline passed before it was sent");
    return true;
  }

  private async verify(i: IntentRow, ctx: PassContext): Promise<void> {
    if (this.expired(i, ctx)) return;
    const terms = termsFromJson(i.terms_json);
    try {
      checkTermsShape(terms);
    } catch (error) {
      this.d.journal.transition(i.intent_id, "PLANNED", "REJECTED", clean(error));
      return;
    }
    const call = buildCall(this.d.wiring, terms);
    if (call.to !== i.to_addr || call.data !== i.data) {
      this.d.journal.transition(
        i.intent_id,
        "PLANNED",
        "REJECTED",
        "TERMS_MISMATCH: the stored call differs from its terms",
      );
      return;
    }
    this.d.journal.transition(i.intent_id, "PLANNED", "VERIFIED", "terms match the call");
  }

  /** The node's simulation of a call, with every token and HSK transfer traced (PRD P7, `preflight.ts`). */
  private simulator(): Simulator {
    return rpcSimulator((method, params) =>
      this.d.client.public.request({ method: method as "eth_call", params: params as never }),
    );
  }

  private vaultView(block: bigint): VaultView {
    const v = { address: this.d.wiring.vault, abi: mandateVaultAbi, blockNumber: block } as const;
    const pub = this.d.client.public;
    return {
      quote: () => pub.readContract({ ...v, functionName: "QUOTE" }),
      assetOf: async (pool) => (await pub.readContract({ ...v, functionName: "pools", args: [pool] })).asset,
      poolOf: (asset) => pub.readContract({ ...v, functionName: "poolOfAsset", args: [asset] }),
    };
  }

  private async simulate(i: IntentRow, ctx: PassContext): Promise<void> {
    if (this.expired(i, ctx)) return;
    try {
      const call = { from: this.d.wiring.agent, to: i.to_addr as Address, data: i.data as Hex };
      // the whole call run on a copy of the chain at the head; its effect on the vault's money is checked, not only
      // that it does not revert
      const sim = await this.simulator().simulate(call, ctx.head.number);
      // a simulation on a fresh fork can outlast the lease: renewed here, so its verdict can be written
      this.holdLease();
      if (sim.status !== "0x1") {
        // decoded by the contracts' own error names, as a failed eth_call would be
        const data = sim.error?.data ?? (sim.returnData !== "0x" ? sim.returnData : undefined);
        const reason = revertReason({ data, message: sim.error?.message ?? "execution reverted" }) ?? "reverted";
        this.d.journal.transition(i.intent_id, "VERIFIED", "REJECTED", `SIMULATION_FAILED: ${reason}`, {
          block: ctx.head.number,
        });
        return;
      }
      const expect = await expectationFor(termsFromJson(i.terms_json), this.vaultView(ctx.head.number));
      this.holdLease();
      const verdict = judgeSimulation(sim, this.d.wiring.vault, expect);
      if (!verdict.ok) {
        this.d.journal.transition(i.intent_id, "VERIFIED", "REJECTED", `SIMULATION_FAILED: ${verdict.reason}`, {
          block: ctx.head.number,
        });
        return;
      }
      const gas = await this.d.client.public.estimateGas({
        account: this.d.wiring.agent,
        to: i.to_addr as Address,
        data: i.data as Hex,
        blockNumber: ctx.head.number,
      });
      this.d.journal.transition(
        i.intent_id,
        "VERIFIED",
        "SIMULATED",
        "simulated at the head; the vault's flows are as the terms say",
        {
          block: ctx.head.number,
          gas,
          simulatedGas: verdict.gasUsed,
          sent: verdict.sent,
          received: verdict.received,
        },
      );
    } catch (error) {
      const reason = revertReason(error);
      if (reason === null) throw error; // a transport failure: try again next pass
      this.d.journal.transition(i.intent_id, "VERIFIED", "REJECTED", `SIMULATION_FAILED: ${reason}`, {
        block: ctx.head.number,
      });
    }
  }

  // ------------------------------------------------------------------------------------------------ the nonce

  private async assignNonce(i: IntentRow, ctx: PassContext): Promise<void> {
    if (this.haltStops(termsFromJson(i.terms_json).kind)) return;
    if (this.expired(i, ctx)) return;
    // one unresolved nonce at a time for this key
    const inFlight = this.d.journal
      .unsettled(this.d.wiring.chainId, this.d.wiring.agent)
      .some(
        (x) =>
          x.intent_id !== i.intent_id && x.nonce !== null && !TERMINAL.has(x.state) && !INCLUDED_STATES.has(x.state),
      );
    if (inFlight) return;
    const latest = await this.d.client.public.getTransactionCount({ address: this.d.wiring.agent, blockTag: "latest" });
    const pending = await this.d.client.public.getTransactionCount({
      address: this.d.wiring.agent,
      blockTag: "pending",
    });
    const j = this.d.journal.highestNonce(this.d.wiring.chainId, this.d.wiring.agent);
    // someone else has used the key: transactions mined beyond the journal's last nonce, or pending beyond it
    if (j >= 0 && latest > j + 1) {
      this.halt(`NONCE_CONFLICT: the chain has ${latest} transactions from the agent; the journal sent ${j + 1}`);
      return;
    }
    const next = Math.max(latest, j + 1);
    if (pending > next) {
      this.halt(
        `NONCE_CONFLICT: the chain has ${pending} transactions pending for the agent; the journal knows ${j + 1}`,
      );
      return;
    }
    this.d.journal.transition(
      i.intent_id,
      "SIMULATED",
      "NONCE_ASSIGNED",
      "nonce allocated",
      { latest, pending, journal: j, block: ctx.head.number },
      { nonce: next },
    );
    this.crash("K2");
  }

  // ------------------------------------------------------------------------------------------------ signing

  /** The first signature for a nonce, or its retirement when the intent was cancelled, halted or expired meanwhile. */
  private async signFirst(i: IntentRow, ctx: PassContext): Promise<void> {
    const existing = this.d.journal.attempts(i.intent_id).at(-1);
    if (existing !== undefined) {
      // stored by a process that stopped before it could move the intent: send what was stored
      this.d.journal.transition(
        i.intent_id,
        "NONCE_ASSIGNED",
        existing.is_cancel === 1 ? "CANCELLING" : "SIGNED",
        "a stored attempt found on restart",
        { txHash: existing.tx_hash },
      );
      return this.broadcastNewest(this.d.journal.intent(i.intent_id) as IntentRow, ctx);
    }
    const retire =
      this.d.journal.flag(`cancel:${i.intent_id}`) !== undefined ||
      this.haltStops(termsFromJson(i.terms_json).kind) ||
      BigInt(i.deadline_unix) <= ctx.head.timestamp;
    return this.sign(i, ctx, retire);
  }

  private async sign(i: IntentRow, ctx: PassContext, cancel: boolean, prev?: AttemptRow): Promise<void> {
    if (i.nonce === null) throw new Error(`intent ${i.intent_id} has no nonce`);
    const terms: Terms = cancel ? { kind: "cancel" } : termsFromJson(i.terms_json);
    const call = buildCall(this.d.wiring, terms);
    // what is signed must be what was stored and approved, byte for byte
    if (!cancel && (call.to !== i.to_addr || call.data !== i.data)) {
      this.d.journal.event("terms.mismatch", {
        intentId: i.intent_id,
        error: "the call to sign differs from the stored one",
      });
      return this.sign(i, ctx, true, prev);
    }
    const ceiling = BigInt(i.fee_ceiling_wei);
    const { nextBaseFee, medianTip } = await ctx.fees();
    const market = initialFees(nextBaseFee, medianTip, this.fees);
    const gas = cancel ? 21_000n : gasLimitFor(BigInt(this.simulatedGas(i)), this.fees);
    let fees: Fees;
    try {
      fees =
        prev === undefined
          ? market
          : bumpedFees(
              { maxFeePerGas: BigInt(prev.max_fee_wei), maxPriorityFeePerGas: BigInt(prev.max_priority_wei) },
              market,
              gas,
              ceiling,
              this.fees,
            );
    } catch (error) {
      if (error instanceof FeeCeilingError) {
        this.d.journal.event("fee.ceiling", { intentId: i.intent_id, error: error.message });
        return;
      }
      throw error;
    }
    if (prev === undefined && gas * fees.maxFeePerGas > ceiling) {
      this.d.journal.event("fee.ceiling", {
        intentId: i.intent_id,
        error: new FeeCeilingError(gas * fees.maxFeePerGas, ceiling).message,
      });
      // nothing was sent yet, and the nonce is this intent's: retire it now with the cheap cancel, rather than hold
      // every later call of this key behind it until its deadline (F12: a keeper checkpoint held nonce 9 for twenty
      // minutes on the paper run while four reference updates expired behind it). The caller plans again.
      if (!cancel) return this.sign(i, ctx, true, prev);
      return;
    }
    const req = {
      chainId: this.d.wiring.chainId,
      from: this.d.wiring.agent,
      to: call.to,
      data: call.data,
      value: 0n,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    };
    try {
      verifyBeforeSigning(this.d.wiring, terms, req, ceiling);
    } catch (error) {
      if (!cancel) {
        // the nonce is held: retire it rather than leave a gap
        this.d.journal.event("terms.mismatch", { intentId: i.intent_id, error: clean(error) });
        return this.sign(i, ctx, true, prev);
      }
      throw error;
    }
    const raw = await this.d.signer.signTransaction({
      type: "eip1559",
      chainId: req.chainId,
      nonce: i.nonce,
      to: req.to,
      data: req.data,
      value: 0n,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
    this.crash(prev === undefined ? (cancel ? "K10a" : "K3") : "K9");
    const seq = this.d.journal.attempts(i.intent_id).length;
    const txHash = keccak256(raw);
    // the attempt and the intent's move are one write: a crash cannot separate them
    const move =
      i.state === "NONCE_ASSIGNED"
        ? {
            expected: "NONCE_ASSIGNED" as const,
            to: cancel ? ("CANCELLING" as const) : ("SIGNED" as const),
            reason: cancel ? "the nonce is retired before anything was sent" : "signed and stored before broadcast",
            evidence: { txHash, nonce: i.nonce },
          }
        : cancel && i.state !== "CANCELLING"
          ? {
              expected: i.state,
              to: "CANCELLING" as const,
              reason: "the nonce is retired with a self-transfer",
              evidence: { txHash },
            }
          : undefined;
    this.d.journal.insertAttempt(
      {
        attempt_id: `${i.intent_id}:${seq}`,
        intent_id: i.intent_id,
        seq,
        tx_hash: txHash,
        raw_tx: raw,
        max_fee_wei: fees.maxFeePerGas.toString(),
        max_priority_wei: fees.maxPriorityFeePerGas.toString(),
        gas_limit: Number(gas),
        is_cancel: cancel ? 1 : 0,
      },
      move,
    );
    if (move === undefined)
      this.d.journal.event("attempt.bump", {
        intentId: i.intent_id,
        txHash,
        maxFee: fees.maxFeePerGas,
        tip: fees.maxPriorityFeePerGas,
      });
    this.crash(prev === undefined ? (cancel ? "K10" : "K4") : "K9b");
    await this.broadcastNewest(this.d.journal.intent(i.intent_id) as IntentRow, ctx);
  }

  private simulatedGas(i: IntentRow): string {
    const t = this.d.journal.transitions(i.intent_id).find((x) => x.to_state === "SIMULATED");
    const ev =
      t?.evidence_json === null || t?.evidence_json === undefined
        ? {}
        : (JSON.parse(t.evidence_json) as { gas?: string });
    return ev.gas ?? "300000";
  }

  // ------------------------------------------------------------------------------------------------ broadcasting

  /** Send the newest attempt's stored bytes. A send error never means failure: resolution by nonce decides. */
  private async broadcastNewest(i: IntentRow, ctx: PassContext): Promise<void> {
    const newest = this.d.journal.attempts(i.intent_id).at(-1);
    if (newest === undefined) return;
    let answer = "accepted";
    try {
      await this.d.client.public.request({ method: "eth_sendRawTransaction", params: [newest.raw_tx as Hex] });
    } catch (error) {
      answer = clean(error);
    }
    this.crash("K5");
    this.d.journal.markBroadcast(newest.attempt_id, ctx.head.number);
    if (/insufficient funds/i.test(answer)) this.halt("INSUFFICIENT_GAS_FUNDS: the agent cannot pay for gas");
    if (i.state === "SIGNED")
      this.d.journal.transition(i.intent_id, "SIGNED", "BROADCAST", "sent", {
        txHash: newest.tx_hash,
        answer: short(answer),
      });
    else
      this.d.journal.event("attempt.broadcast", {
        intentId: i.intent_id,
        txHash: newest.tx_hash,
        answer: short(answer),
      });
  }

  // ------------------------------------------------------------------------------------------------ resolution by nonce

  private async resolve(i: IntentRow, ctx: PassContext): Promise<void> {
    if (i.nonce === null) return;
    const attempts = this.d.journal.attempts(i.intent_id);
    // 1. a receipt for any of our attempts settles it (a CONFLICT included: our receipt can be late)
    for (const a of attempts) {
      const receipt = await this.receipt(a.tx_hash as Hex);
      if (receipt !== null) return this.included(i, a, receipt, attempts);
    }
    if (i.state === "CONFLICT") return;
    const latest = await this.d.client.public.getTransactionCount({ address: this.d.wiring.agent, blockTag: "latest" });
    if (latest > i.nonce) {
      // 2. the nonce is spent but none of our receipts is found. If the node still knows one of our transactions by
      //    hash in a block, it is ours and its receipt is late: wait. Only when none of ours can be found at all does
      //    the wait count toward a conflict.
      if (await this.minedByHash(attempts)) {
        this.conflictSeenAt.delete(i.intent_id);
        return;
      }
      const first = this.conflictSeenAt.get(i.intent_id) ?? ctx.head.number;
      this.conflictSeenAt.set(i.intent_id, first);
      if (ctx.head.number - first >= BigInt(this.timings.conflictConfirmBlocks)) {
        this.d.journal.transition(
          i.intent_id,
          i.state,
          "CONFLICT",
          "the nonce was spent by a transaction that is not ours",
        );
        this.halt(`CONFLICT: nonce ${i.nonce} of the agent was spent by a foreign transaction`);
      }
      return;
    }
    this.conflictSeenAt.delete(i.intent_id);
    // 3. the nonce is open
    const newest = attempts.at(-1);
    if (newest === undefined) return;
    if (newest.broadcast_count === 0) {
      // stored but never sent (a process stopped between the two): send it now
      return this.broadcastNewest(i, ctx);
    }
    if (i.state === "UNKNOWN" || i.state === "BROADCAST") {
      this.d.journal.transition(
        i.intent_id,
        i.state,
        i.state === "UNKNOWN" && newest.is_cancel === 1 ? "CANCELLING" : "PENDING",
        "the nonce is open and our transaction is out",
      );
    }
    const fresh = this.d.journal.intent(i.intent_id) as IntentRow;
    // a cancel request, a halt or the deadline (a swap past it would revert anyway): the nonce is retired
    const retire =
      this.d.journal.flag(`cancel:${i.intent_id}`) !== undefined ||
      this.haltStops(termsFromJson(i.terms_json).kind) ||
      BigInt(i.deadline_unix) <= ctx.head.timestamp;
    if (newest.is_cancel === 0 && retire) return this.sign(fresh, ctx, true, newest);
    // timing comes from the journal, so it survives a restart
    const since = ctx.head.number - BigInt(newest.first_broadcast_block ?? Number(ctx.head.number));
    // an attempt the market has priced out is replaced (same nonce, higher fees): sending its bytes again cannot help
    const fees = { maxFeePerGas: BigInt(newest.max_fee_wei), maxPriorityFeePerGas: BigInt(newest.max_priority_wei) };
    if (since >= BigInt(this.timings.inclusionTimeoutBlocks)) {
      const market = await ctx.fees();
      if (underpriced(fees, market.nextBaseFee, market.medianTip))
        return this.sign(fresh, ctx, newest.is_cancel === 1, newest);
    }
    const seen = await this.inMempool(attempts);
    const sinceLast = ctx.head.number - BigInt(newest.last_broadcast_block ?? Number(ctx.head.number));
    if (!seen && sinceLast >= BigInt(this.timings.dropTimeoutBlocks)) {
      this.d.journal.setAttemptState(newest.attempt_id, "DROPPED");
      if (newest.broadcast_count < this.timings.maxRebroadcasts) {
        // the same bytes again: they can be included at most once
        return this.broadcastNewest(fresh, ctx);
      }
      // sent as often as allowed and still missing: replace it
      return this.sign(fresh, ctx, newest.is_cancel === 1, newest);
    }
  }

  private async receipt(hash: Hex): Promise<TransactionReceipt | null> {
    try {
      return await this.d.client.public.getTransactionReceipt({ hash });
    } catch (error) {
      if (/could not be found|not found/i.test(message(error))) return null;
      throw error;
    }
  }

  /** Whether the node knows any of our attempts as a transaction in a block. */
  private async minedByHash(attempts: readonly AttemptRow[]): Promise<boolean> {
    for (const a of attempts) {
      const tx = await this.transaction(a.tx_hash as Hex);
      if (tx !== null && tx.blockNumber !== null) return true;
    }
    return false;
  }

  private async inMempool(attempts: readonly AttemptRow[]): Promise<boolean> {
    for (const a of attempts) if ((await this.transaction(a.tx_hash as Hex)) !== null) return true;
    return false;
  }

  private async transaction(hash: Hex): Promise<{ blockNumber: bigint | null } | null> {
    try {
      return await this.d.client.public.getTransaction({ hash });
    } catch (error) {
      if (/could not be found|not found/i.test(message(error))) return null;
      throw error;
    }
  }

  private async included(
    i: IntentRow,
    mined: AttemptRow,
    r: TransactionReceipt,
    all: readonly AttemptRow[],
  ): Promise<void> {
    const l1Fee = (r as unknown as { l1Fee?: bigint }).l1Fee ?? 0n;
    this.d.journal.recordInclusion({
      attempt_id: mined.attempt_id,
      block_number: Number(r.blockNumber),
      block_hash: r.blockHash,
      tx_index: r.transactionIndex,
      status: r.status === "success" ? 1 : 0,
      gas_used: r.gasUsed.toString(),
      effective_gas_price: r.effectiveGasPrice.toString(),
      l1_fee: l1Fee.toString(),
    });
    this.crash("K6");
    this.d.journal.setAttemptState(mined.attempt_id, "MINED");
    for (const a of all)
      if (a.attempt_id !== mined.attempt_id) this.d.journal.setAttemptState(a.attempt_id, "SUPERSEDED");
    const paid = r.gasUsed * r.effectiveGasPrice + l1Fee;
    const evidence = {
      txHash: r.transactionHash,
      block: r.blockNumber,
      blockHash: r.blockHash,
      gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice,
      l1Fee,
      paidWei: paid,
    };
    if (mined.is_cancel === 1) {
      this.d.journal.transition(
        i.intent_id,
        i.state,
        "CANCELLED",
        "the nonce was retired by our self-transfer",
        evidence,
        { included_attempt_id: mined.attempt_id },
      );
      return;
    }
    const ok = r.status === "success";
    this.d.journal.transition(
      i.intent_id,
      i.state,
      ok ? "INCLUDED" : "INCLUDED_REVERTED",
      ok ? "included" : "included and reverted",
      evidence,
      { included_attempt_id: mined.attempt_id },
    );
    if (ok && hasFill(i.kind)) await this.reconcile(i, r);
  }

  private async reconcile(i: IntentRow, r: TransactionReceipt): Promise<void> {
    const fill = await reconcileFill(this.d.client, this.d.wiring, termsFromJson(i.terms_json), r);
    this.d.journal.recordFill({
      intent_id: i.intent_id,
      tx_hash: r.transactionHash,
      block_hash: r.blockHash,
      amount_in: fill.amountIn.toString(),
      amount_out: fill.amountOut.toString(),
      sources_json: JSON.stringify(fill.sources, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      verdict: fill.verdict,
    });
    this.crash("K7");
    if (fill.verdict === "DISAGREED") this.halt(`DISAGREED: the records of swap ${r.transactionHash} do not agree`);
  }

  // ------------------------------------------------------------------------------------------------ finality and reorgs

  private reorged(
    i: IntentRow,
    inc: { attempt_id: string; block_hash: string; block_number: number },
    now: string | null,
  ): void {
    // the block that held it is no longer canonical: back to pending, the fill from that block is dropped, and
    // resolution finds the transaction again (re-mined, back in a mempool, or with its nonce reopened)
    this.d.journal.markNonCanonical(inc.attempt_id, inc.block_hash);
    if (this.d.journal.fill(i.intent_id) !== undefined) this.d.journal.deleteFill(i.intent_id);
    this.d.journal.event("reorg", { intentId: i.intent_id, block: inc.block_number, was: inc.block_hash, now });
    this.d.journal.transition(i.intent_id, i.state, "PENDING", "reorg: the inclusion block left the canonical chain", {
      block: inc.block_number,
    });
  }

  private async finality(i: IntentRow, ctx: PassContext): Promise<void> {
    if (i.included_attempt_id === null) return;
    const inc = this.d.journal.canonicalInclusion(i.included_attempt_id);
    if (inc === undefined) return;
    const n = BigInt(inc.block_number);
    if (n > ctx.head.number) return this.reorged(i, inc, null); // the chain is now shorter than the inclusion
    const tags = await ctx.tags();
    const due = n <= tags.safe || n <= tags.finalized;
    const needsFill =
      hasFill(i.kind) && i.state !== "INCLUDED_REVERTED" && this.d.journal.fill(i.intent_id) === undefined;
    // nothing to move it on yet, and looked at recently: its block is checked again later, not every block
    const last = this.finalityCheckedAt.get(i.intent_id);
    if (!due && !needsFill && last !== undefined && this.clock() - last < FINALITY_RECHECK_MS) return;
    this.finalityCheckedAt.set(i.intent_id, this.clock());
    const now = await this.d.client.block(n);
    if (now.hash !== inc.block_hash) return this.reorged(i, inc, now.hash);
    if (hasFill(i.kind) && i.state !== "INCLUDED_REVERTED" && this.d.journal.fill(i.intent_id) === undefined) {
      const r = await this.d.client.public.getTransactionReceipt({
        hash: (this.d.journal.attempt(inc.attempt_id) as AttemptRow).tx_hash as Hex,
      });
      await this.reconcile(i, r);
    }
    if (n <= tags.finalized) {
      this.finalityCheckedAt.delete(i.intent_id);
      this.crash("K8");
      this.d.journal.transition(
        i.intent_id,
        i.state,
        i.state === "INCLUDED_REVERTED" ? "FINAL_REVERTED" : "FINAL",
        "the inclusion block is finalized and still canonical",
        { block: n, finalized: tags.finalized },
      );
    } else if (n <= tags.safe && i.state === "INCLUDED") {
      this.d.journal.transition(i.intent_id, "INCLUDED", "SAFE", "the inclusion block is safe and still canonical", {
        block: n,
        safe: tags.safe,
      });
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An error's message for the journal and the event stream: first line only, with any URL taken out. */
export function clean(error: unknown): string {
  return short(message(error)).replace(/[a-z]+:\/\/[^\s"']+/gi, "[url]");
}

function short(s: string): string {
  return s.split("\n")[0]?.slice(0, 200) ?? "";
}

/** The vault's, the book's or the feed's named error from a failed call, or null when it was not a revert. */
export function revertReason(error: unknown): string | null {
  const walk = (e: unknown): Hex | null => {
    if (e === null || typeof e !== "object") return null;
    const data = (e as { data?: unknown }).data;
    if (typeof data === "string" && data.startsWith("0x")) return data as Hex;
    if (data !== null && typeof data === "object" && typeof (data as { data?: unknown }).data === "string")
      return (data as { data: Hex }).data;
    return walk((e as { cause?: unknown }).cause);
  };
  const data = walk(error);
  const text = message(error);
  if (data !== null && data.length >= 10) {
    for (const abi of [mandateVaultAbi, decisionBookAbi, referenceFeedAbi]) {
      try {
        const d = decodeErrorResult({ abi, data });
        return `${d.errorName}(${(d.args ?? []).map((x) => String(x)).join(", ")})`;
      } catch {
        // not this contract's error
      }
    }
    return `reverted with ${data.slice(0, 10)}`;
  }
  return /revert/i.test(text) ? `reverted: ${clean(text)}` : null;
}
