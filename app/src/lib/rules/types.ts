/**
 * An owner's signed rule in the app (`MandateVault.Rule`, HUMAN 14), and the facts a rule is built and described
 * against. Amounts are base units: quote units for a buy, asset units for a sell.
 */
import type { Address } from "viem";

export type Side = "buy" | "sell";

export interface RuleTerms {
  readonly pool: Address;
  readonly buy: boolean;
  /** The pool's tick at the owner's price limit: a buy never pays more per asset, a sell never takes less. */
  readonly limitTick: number;
  readonly total: bigint;
  readonly maxPerFill: bigint;
  readonly minInterval: number;
  readonly expiry: bigint;
  readonly salt: bigint;
}

/** A pool the vault lists, with what a rule needs to know about it. */
export interface RulePool {
  readonly pool: Address;
  readonly symbol: string;
  readonly assetDecimals: number;
  readonly assetIsToken0: boolean;
  readonly enabled: boolean;
  readonly sellOnly: boolean;
  /** The pool's tick now; null when it could not be read. */
  readonly tick: number | null;
}

/** The vault as a rule sees it, read at one block. */
export interface RuleFacts {
  readonly chainId: number;
  readonly vault: Address;
  readonly owner: Address;
  readonly guardian: Address | null;
  /** `ruleEpoch()`: what an owner's signature must name now. */
  readonly epoch: bigint;
  /** The block's time, in seconds. */
  readonly now: number;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  /** The most the mandate lets one trade be, in quote units. */
  readonly maxTradeQuote: bigint;
  readonly entriesPaused: boolean;
  readonly pools: readonly RulePool[];
}
