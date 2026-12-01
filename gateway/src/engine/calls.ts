// Every call the agent key may make, built from approved terms, and the check that what is about to be signed is
// exactly what was approved (invariant I4 of research/harvest/CHAIN_LAYER_SPEC.md). The agent key can reach three
// contracts, the vault, the decision book and the arbitrage executor, plus a zero-value transfer to itself to retire a
// nonce (I10).
import { decodeFunctionData, encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { arbExecutorAbi, decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";

export interface TradeTerms {
  readonly pool: Address;
  readonly buy: boolean;
  readonly amountIn: bigint;
  readonly minOut: bigint;
  readonly deadline: bigint;
  readonly decisionId: bigint;
}

/** An owner's signed rule (`MandateVault.Rule`, HUMAN 14): what the vault checks the owner's signature over. */
export interface RuleTerms {
  readonly pool: Address;
  readonly buy: boolean;
  readonly limitTick: number;
  readonly total: bigint;
  readonly maxPerFill: bigint;
  readonly minInterval: number;
  readonly expiry: bigint;
  readonly salt: bigint;
}

export interface NoteTerms {
  readonly pool: Address;
  readonly above: boolean;
  readonly levelTick: number;
  readonly probBps: number;
  readonly horizon: number;
  readonly trade: boolean;
}

/** One leg of an arbitrage: how the venue is reached (`ArbExecutor.Kind`: 0 V3, 1 Uniswap V2, 2 Solidly) and where. */
export interface ArbLeg {
  readonly kind: 0 | 1 | 2;
  readonly pool: Address;
}

/** `ArbExecutor.arb`'s arguments (AR4): sized exactly by the core, the floor at the expected profit. */
export interface ArbTerms {
  readonly asset: Address;
  readonly buy: ArbLeg;
  readonly buyFactory: Address;
  readonly sell: ArbLeg;
  readonly sellFactory: Address;
  readonly amountIn: bigint;
  readonly minProfit: bigint;
  readonly deadline: bigint;
}

/** The vault's mandate, field for field (contracts/src/MandateVault.sol `Mandate`). */
export interface MandateTerms {
  readonly version: bigint;
  readonly expiry: bigint;
  readonly maxTradeQuote: bigint;
  readonly dailyNotionalQuote: bigint;
  readonly dailyCostQuote: bigint;
  readonly maxTradesPerDay: number;
  readonly cooldown: number;
  readonly maxAssetBps: number;
  readonly minCashBps: number;
  readonly maxSlippageBps: number;
  readonly maxSpotTwapBps: number;
  readonly maxRefDevBps: number;
  readonly maxImpactBps: number;
  readonly dailyLossBps: number;
  readonly minTradeProbBps: number;
  readonly stopLossBps: number;
  readonly trailingBps: number;
  readonly maxHolding: number;
  readonly takeProfitBps: number;
  readonly exitSlipBps: number;
  readonly twapWindow: number;
  readonly heartbeatTimeout: number;
  readonly closeOnHalt: boolean;
}

export type Terms =
  | { readonly kind: "commit"; readonly commitHash: Hex; readonly executionHash: Hex }
  | {
      readonly kind: "reveal";
      readonly id: bigint;
      readonly note: NoteTerms;
      readonly salt: Hex;
      readonly text: string;
    }
  | { readonly kind: "settle"; readonly id: bigint }
  /** Score a decision never revealed, after the reveal grace (anyone may). */
  | { readonly kind: "settleUnrevealed"; readonly id: bigint }
  /** Write the world reference for a pool (the keeper alone may, within the feed's bounds). */
  | { readonly kind: "refUpdate"; readonly pool: Address; readonly tick: number }
  | { readonly kind: "swap"; readonly trade: TradeTerms }
  /** One fill of an owner's signed rule: the vault checks the signature, the rule and every gate but the decision. */
  | {
      readonly kind: "ruleFill";
      readonly rule: RuleTerms;
      readonly signature: Hex;
      readonly amountIn: bigint;
      readonly minOut: bigint;
      readonly deadline: bigint;
    }
  /** An atomic arbitrage through `ArbExecutor`: it never spends the vault's money and reverts unless it profits. */
  | { readonly kind: "arb"; readonly arb: ArbTerms }
  | { readonly kind: "heartbeat" }
  /** Sell up to `maxSliceIn` of a position whose exit rule has fired, at the vault's exit band (anyone may). */
  | { readonly kind: "stopOut"; readonly asset: Address; readonly maxSliceIn: bigint }
  /** Roll the vault's day and re-mark its risk state (anyone may). */
  | { readonly kind: "checkpoint" }
  /** `MandateVault.reconcile`: compare a token's balance with the book; a shortfall pauses entries (PRD P10). */
  | { readonly kind: "reconcile"; readonly token: Address }
  /** Commit the root of the next contiguous range of the record (the agent alone may). */
  | { readonly kind: "anchor"; readonly root: Hex; readonly fromRecord: bigint; readonly toRecord: bigint }
  | { readonly kind: "pauseEntries"; readonly reason: Hex }
  | { readonly kind: "tighten"; readonly mandate: MandateTerms }
  /**
   * The owner's EIP-712 signature over a new mandate, relayed so the owner pays no gas (PRD C5'). The vault checks the
   * signature itself; the keeper only carries it, and the preflight refuses one the vault would refuse.
   */
  | {
      readonly kind: "mandateWithSig";
      readonly mandate: MandateTerms;
      readonly deadline: bigint;
      readonly signature: Hex;
    }
  | { readonly kind: "cancel" };

export interface Wiring {
  readonly chainId: number;
  /** The key this engine signs with: the agent's, or the keeper's. */
  readonly agent: Address;
  readonly vault: Address;
  readonly book: Address;
  /** The reference feed, which only the keeper writes. */
  readonly feed?: Address;
  /** The arbitrage executor serving this vault, when one is deployed. */
  readonly arb?: Address;
}

/** The calls the agent's key may make. */
export const AGENT_KINDS: ReadonlySet<string> = new Set([
  "commit",
  "reveal",
  "settle",
  "swap",
  "ruleFill",
  "arb",
  "heartbeat",
  "pauseEntries",
  "tighten",
  "stopOut",
  "checkpoint",
  "anchor",
  "cancel",
]);

/** The calls the keeper's key may make: the reference, settlements, stops anyone may take, and the day. */
export const KEEPER_KINDS: ReadonlySet<string> = new Set([
  "refUpdate",
  "settle",
  "settleUnrevealed",
  "stopOut",
  "checkpoint",
  "reconcile",
  "mandateWithSig",
  "cancel",
]);

/** Calls whose authority is the owner's own signature, checked by the vault, rather than the risk kernel's approval. */
export const OWNER_SIGNED_KINDS: ReadonlySet<string> = new Set(["mandateWithSig"]);

export interface BuiltCall {
  readonly to: Address;
  readonly data: Hex;
  readonly value: 0n;
}

/** The call for a set of terms. */
export function buildCall(w: Wiring, t: Terms): BuiltCall {
  switch (t.kind) {
    case "commit":
      return {
        to: w.book,
        value: 0n,
        data: encodeFunctionData({
          abi: decisionBookAbi,
          functionName: "commit",
          args: [t.commitHash, t.executionHash],
        }),
      };
    case "reveal":
      return {
        to: w.book,
        value: 0n,
        data: encodeFunctionData({
          abi: decisionBookAbi,
          functionName: "reveal",
          args: [t.id, t.note, t.salt, t.text],
        }),
      };
    case "settle":
      return {
        to: w.book,
        value: 0n,
        data: encodeFunctionData({ abi: decisionBookAbi, functionName: "settle", args: [t.id] }),
      };
    case "settleUnrevealed":
      return {
        to: w.book,
        value: 0n,
        data: encodeFunctionData({ abi: decisionBookAbi, functionName: "settleUnrevealed", args: [t.id] }),
      };
    case "refUpdate": {
      if (w.feed === undefined) throw new Error("this engine has no reference feed to write");
      return {
        to: w.feed,
        value: 0n,
        data: encodeFunctionData({ abi: referenceFeedAbi, functionName: "update", args: [t.pool, t.tick] }),
      };
    }
    case "swap":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "swap", args: [t.trade] }),
      };
    case "ruleFill":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({
          abi: mandateVaultAbi,
          functionName: "swapByRule",
          args: [t.rule, t.signature, t.amountIn, t.minOut, t.deadline],
        }),
      };
    case "arb": {
      if (w.arb === undefined) throw new Error("this engine has no arbitrage executor");
      const a = t.arb;
      return {
        to: w.arb,
        value: 0n,
        data: encodeFunctionData({
          abi: arbExecutorAbi,
          functionName: "arb",
          args: [a.asset, a.buy, a.buyFactory, a.sell, a.sellFactory, a.amountIn, a.minProfit, a.deadline],
        }),
      };
    }
    case "heartbeat":
      return { to: w.vault, value: 0n, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "heartbeat" }) };
    case "stopOut":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "stopOut", args: [t.asset, t.maxSliceIn] }),
      };
    case "checkpoint":
      return { to: w.vault, value: 0n, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "checkpoint" }) };
    case "reconcile":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "reconcile", args: [t.token] }),
      };
    case "anchor":
      return {
        to: w.book,
        value: 0n,
        data: encodeFunctionData({
          abi: decisionBookAbi,
          functionName: "anchor",
          args: [t.root, t.fromRecord, t.toRecord],
        }),
      };
    case "pauseEntries":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "pauseEntries", args: [t.reason] }),
      };
    case "tighten":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "tighten", args: [t.mandate] }),
      };
    case "mandateWithSig":
      return {
        to: w.vault,
        value: 0n,
        data: encodeFunctionData({
          abi: mandateVaultAbi,
          functionName: "setMandateWithSig",
          args: [t.mandate, t.deadline, t.signature],
        }),
      };
    case "cancel":
      return { to: w.agent, value: 0n, data: "0x" };
  }
}

export class TermsMismatchError extends Error {
  constructor(what: string) {
    super(`TERMS_MISMATCH: ${what}`);
  }
}

export interface SignRequest {
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

const eq = (x: string, y: string): boolean => x.toLowerCase() === y.toLowerCase();

function sameArgs(decoded: readonly unknown[], expected: readonly unknown[]): boolean {
  const norm = (v: unknown): unknown =>
    typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)
      ? getAddress(v)
      : typeof v === "number"
        ? BigInt(v)
        : Array.isArray(v)
          ? v.map(norm)
          : v !== null && typeof v === "object"
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]))
            : v;
  return JSON.stringify(decoded.map(norm), big) === JSON.stringify(expected.map(norm), big);
}

const big = (_k: string, v: unknown): unknown => (typeof v === "bigint" ? `${v}n` : v);

/**
 * Decode what is about to be signed and compare every part with the approved terms, with no network call in between.
 * Any difference refuses the signature.
 */
export function verifyBeforeSigning(w: Wiring, t: Terms, req: SignRequest, feeCeilingWei: bigint): void {
  if (req.chainId !== w.chainId) throw new TermsMismatchError(`chain ${req.chainId} is not ${w.chainId}`);
  if (!eq(req.from, w.agent)) throw new TermsMismatchError("not signed by the agent key");
  if (req.value !== 0n) throw new TermsMismatchError("the agent never sends value");
  if (req.gas * req.maxFeePerGas > feeCeilingWei) {
    throw new TermsMismatchError(`gas ${req.gas} at ${req.maxFeePerGas} wei is above the fee ceiling ${feeCeilingWei}`);
  }
  if (req.maxPriorityFeePerGas > req.maxFeePerGas) throw new TermsMismatchError("the tip is above the fee cap");
  const expected = buildCall(w, t);
  if (!eq(req.to, expected.to)) throw new TermsMismatchError(`target ${req.to} is not ${expected.to}`);
  if (t.kind === "cancel") {
    if (req.data !== "0x") throw new TermsMismatchError("a cancel carries no data");
    return;
  }
  const abi = eq(expected.to, w.vault)
    ? mandateVaultAbi
    : w.feed !== undefined && eq(expected.to, w.feed)
      ? referenceFeedAbi
      : w.arb !== undefined && eq(expected.to, w.arb)
        ? arbExecutorAbi
        : decisionBookAbi;
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi, data: req.data }) as { functionName: string; args?: readonly unknown[] };
  } catch {
    throw new TermsMismatchError("the data does not decode as a call the agent may make");
  }
  const want = decodeFunctionData({ abi, data: expected.data }) as { functionName: string; args?: readonly unknown[] };
  if (decoded.functionName !== want.functionName)
    throw new TermsMismatchError(`function ${decoded.functionName} is not ${want.functionName}`);
  if (!sameArgs(decoded.args ?? [], want.args ?? []))
    throw new TermsMismatchError(`the arguments of ${want.functionName} differ from the approval`);
  checkTermsShape(t);
}

/**
 * What the terms alone must hold, whatever the call: a floor on every trade, a size on every trade and stop. Checked
 * when an intent is verified, before it holds a nonce, so a bad one is refused without a cancel to pay for; and again
 * before signing.
 */
export function checkTermsShape(t: Terms): void {
  if (t.kind === "swap" && t.trade.minOut === 0n) throw new TermsMismatchError("a swap needs a minimum out");
  if (t.kind === "ruleFill" && (t.minOut === 0n || t.amountIn === 0n))
    throw new TermsMismatchError("a rule's fill needs a size and a minimum out");
  if (t.kind === "arb" && (t.arb.minProfit === 0n || t.arb.amountIn === 0n))
    throw new TermsMismatchError("an arbitrage needs a size and a floor above zero");
  if (t.kind === "stopOut" && t.maxSliceIn === 0n) throw new TermsMismatchError("a stop sells a positive slice");
}

/** Terms as JSON for the journal: every bigint as `{"$big": "<decimal>"}`, so no string a caller sends can be read back
 *  as a number (a reveal text of "42n" stays text). */
export function termsToJson(t: Terms): string {
  return JSON.stringify(t, (_k, v: unknown) => (typeof v === "bigint" ? { $big: v.toString() } : v));
}

/** Terms back from the journal. */
export function termsFromJson(s: string): Terms {
  return JSON.parse(s, (_k, v: unknown) => {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      const big = (v as { $big?: unknown }).$big;
      if (keys.length === 1 && typeof big === "string" && /^-?\d+$/.test(big)) return BigInt(big);
    }
    return v;
  }) as Terms;
}
