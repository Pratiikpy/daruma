/**
 * What the owner's wallet signs for a rule (`eth_signTypedData_v4`): the vault's EIP-712 domain (the mandate's own) and
 * `Rule(address pool,bool buy,int24 limitTick,uint256 total,uint256 maxPerFill,uint32 minInterval,uint64 expiry,
 * uint256 salt,uint64 epoch)` (`MandateRules.RULE_TYPEHASH`). The epoch is the vault's `ruleEpoch()` when signing, so
 * "Stop every rule" voids every rule signed before it.
 */
import { hashTypedData, type Address, type Hex } from "viem";
import { vaultDomain } from "../controls/mandate";
import type { RuleTerms } from "./types";

export const RULE_TYPES = {
  Rule: [
    { name: "pool", type: "address" },
    { name: "buy", type: "bool" },
    { name: "limitTick", type: "int24" },
    { name: "total", type: "uint256" },
    { name: "maxPerFill", type: "uint256" },
    { name: "minInterval", type: "uint32" },
    { name: "expiry", type: "uint64" },
    { name: "salt", type: "uint256" },
    { name: "epoch", type: "uint64" },
  ],
} as const;

export interface RuleSignTarget {
  readonly chainId: number;
  readonly vault: Address;
  readonly epoch: bigint;
}

export function ruleTypedData(rule: RuleTerms, t: RuleSignTarget) {
  return {
    domain: vaultDomain(t.chainId, t.vault),
    types: RULE_TYPES,
    primaryType: "Rule" as const,
    message: { ...rule, epoch: t.epoch },
  };
}

/** The vault's `ruleDigest` at epoch `t.epoch`, and the id of the rule signed under it. */
export function ruleDigest(rule: RuleTerms, t: RuleSignTarget): Hex {
  return hashTypedData(ruleTypedData(rule, t));
}
