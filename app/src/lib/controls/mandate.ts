/**
 * The vault's mandate in the app: its fields, which way each one is tighter, and the owner's signature over it. Ported
 * field for field from the contract (`contracts/src/libraries/MandateRules.sol`): `looserField`, `validate` and the
 * EIP-712 type, so the app tells the owner exactly what the vault will do with a change before it is signed.
 */
import { hashStruct, hashTypedData, type Address, type Hex } from "viem";

export interface Mandate {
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

export type Field = Exclude<keyof Mandate, "version">;

/** In the contract's order: `looserField` returns the 1-based index of the first looser field in this list. */
export const FIELDS: readonly Field[] = [
  "expiry",
  "maxTradeQuote",
  "dailyNotionalQuote",
  "dailyCostQuote",
  "maxTradesPerDay",
  "cooldown",
  "maxAssetBps",
  "minCashBps",
  "maxSlippageBps",
  "maxSpotTwapBps",
  "maxRefDevBps",
  "maxImpactBps",
  "dailyLossBps",
  "minTradeProbBps",
  "stopLossBps",
  "trailingBps",
  "maxHolding",
  "takeProfitBps",
  "exitSlipBps",
  "twapWindow",
  "heartbeatTimeout",
  "closeOnHalt",
];

const BPS = 10_000;
const MIN_TWAP_WINDOW = 300;
const MAX_TWAP_WINDOW = 1_800; // MandateRules.MAX_TWAP_WINDOW
const MAX_EXIT_SLIP_BPS = 500;

/** Larger is looser for these; smaller is looser for the rest, except the exit rules (below). */
const LARGER_IS_LOOSER = new Set<Field>([
  "expiry",
  "maxTradeQuote",
  "dailyNotionalQuote",
  "dailyCostQuote",
  "maxTradesPerDay",
  "maxAssetBps",
  "maxSlippageBps",
  "maxSpotTwapBps",
  "maxRefDevBps",
  "maxImpactBps",
  "dailyLossBps",
  "exitSlipBps",
]);
const SMALLER_IS_LOOSER = new Set<Field>(["cooldown", "minCashBps", "minTradeProbBps", "twapWindow"]);
/** Optional exits: off (zero) is the loosest; otherwise a larger value is looser (`_looserExit`). */
const EXIT_RULES = new Set<Field>(["stopLossBps", "trailingBps", "maxHolding", "takeProfitBps", "heartbeatTimeout"]);

function looser(field: Field, next: Mandate, cur: Mandate): boolean {
  const n = next[field];
  const c = cur[field];
  if (field === "closeOnHalt") return c === true && n === false;
  const a = BigInt(n as bigint | number);
  const b = BigInt(c as bigint | number);
  if (LARGER_IS_LOOSER.has(field)) return a > b;
  if (SMALLER_IS_LOOSER.has(field)) return a < b;
  if (EXIT_RULES.has(field)) return b !== 0n && (a === 0n || a > b);
  throw new Error(`no rule for ${field}`);
}

/** `MandateRules.looserField`: the first field in which `next` is looser than `cur`, or null when it is as tight. */
export function looserField(next: Mandate, cur: Mandate): Field | null {
  for (const f of FIELDS) if (looser(f, next, cur)) return f;
  return null;
}

/** Every field `next` loosens, not only the first: what a proposal card lists as waiting for the delay. */
export function looserFields(next: Mandate, cur: Mandate): Field[] {
  return FIELDS.filter((f) => looser(f, next, cur));
}

/**
 * `MandateRules.validate`: the reason a mandate is out of range, or null. The vault also checks, when a mandate is
 * applied, that every listed pool keeps enough price history for its TWAP window (`VaultAdmin._checkHistory`); that
 * reads the pools, so it is not repeated here: every route is simulated against the vault before anything is signed
 * or sent, and a short history comes back as the vault's own refusal.
 */
export function invalid(m: Mandate): string | null {
  if (m.maxAssetBps > BPS || m.minCashBps > BPS || m.maxSlippageBps >= BPS || m.maxRefDevBps >= BPS) return "bps";
  if (m.dailyLossBps >= BPS || m.minTradeProbBps > BPS || m.stopLossBps >= BPS || m.trailingBps >= BPS) return "bps";
  if (m.twapWindow < MIN_TWAP_WINDOW || m.twapWindow > MAX_TWAP_WINDOW) return "twapWindow";
  if (m.exitSlipBps === 0 || m.exitSlipBps > MAX_EXIT_SLIP_BPS) return "exitSlip";
  if (m.maxImpactBps === 0 || m.maxSpotTwapBps === 0) return "bands";
  return null;
}

export const MANDATE_TYPES = {
  Mandate: [
    { name: "version", type: "uint64" },
    { name: "expiry", type: "uint64" },
    { name: "maxTradeQuote", type: "uint128" },
    { name: "dailyNotionalQuote", type: "uint128" },
    { name: "dailyCostQuote", type: "uint128" },
    { name: "maxTradesPerDay", type: "uint16" },
    { name: "cooldown", type: "uint32" },
    { name: "maxAssetBps", type: "uint16" },
    { name: "minCashBps", type: "uint16" },
    { name: "maxSlippageBps", type: "uint16" },
    { name: "maxSpotTwapBps", type: "uint16" },
    { name: "maxRefDevBps", type: "uint16" },
    { name: "maxImpactBps", type: "uint16" },
    { name: "dailyLossBps", type: "uint16" },
    { name: "minTradeProbBps", type: "uint16" },
    { name: "stopLossBps", type: "uint16" },
    { name: "trailingBps", type: "uint16" },
    { name: "maxHolding", type: "uint32" },
    { name: "takeProfitBps", type: "uint16" },
    { name: "exitSlipBps", type: "uint16" },
    { name: "twapWindow", type: "uint32" },
    { name: "heartbeatTimeout", type: "uint32" },
    { name: "closeOnHalt", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export interface SignTarget {
  readonly chainId: number;
  readonly vault: Address;
  readonly nonce: bigint;
  readonly deadline: bigint;
}

/** The vault's EIP-712 domain: the mandate and every owner-signed rule are signed under it. */
export function vaultDomain(chainId: number, vault: Address) {
  return { name: "Daruma MandateVault", version: "1", chainId, verifyingContract: vault };
}

/** What the owner's wallet signs (`eth_signTypedData_v4`): the vault's EIP-712 domain and the mandate with its nonce. */
export function typedData(m: Mandate, t: SignTarget) {
  return {
    domain: vaultDomain(t.chainId, t.vault),
    types: MANDATE_TYPES,
    primaryType: "Mandate" as const,
    message: { ...m, nonce: t.nonce, deadline: t.deadline },
  };
}

/** The digest the vault checks (`mandateDigest`), computed here so a test can compare it with the vault's own view. */
export function digest(m: Mandate, t: SignTarget): Hex {
  return hashTypedData(typedData(m, t));
}

/** The vault's `mandateHash()`: the mandate's EIP-712 struct hash with nonce and deadline zero (`MandateRules.structHash`). */
export function mandateHash(m: Mandate): Hex {
  return hashStruct({ types: MANDATE_TYPES, primaryType: "Mandate", data: { ...m, nonce: 0n, deadline: 0n } });
}
