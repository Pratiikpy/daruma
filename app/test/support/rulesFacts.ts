// The vault as a rule sees it, for tests: WHSK (18 decimals) against a 6-decimal quote, in either token order.
import { priceAtTick } from "../../src/lib/card";
import { limitTickFor, priceFromDecimal } from "../../src/lib/rules/price";
import type { RuleFacts, RulePool } from "../../src/lib/rules/types";

export const VAULT = "0x1111111111111111111111111111111111111111" as const;
export const POOL_A = "0x2222222222222222222222222222222222222222" as const;
export const POOL_B = "0x3333333333333333333333333333333333333333" as const;
export const NOW = 1_800_000_000;

/** The pool tick at which WHSK costs `price` quote, for a pool where the asset is token0 or token1. */
export function tickAt(price: string, assetIsToken0: boolean): number {
  const p = priceFromDecimal(price, 6, 18);
  if (p === null) throw new Error(price);
  const t = limitTickFor(p, assetIsToken0, "buy");
  if (t === null) throw new Error(price);
  return t;
}

export function pool(over: Partial<RulePool> = {}): RulePool {
  const assetIsToken0 = over.assetIsToken0 ?? true;
  return {
    pool: POOL_A,
    symbol: "WHSK",
    assetDecimals: 18,
    assetIsToken0,
    enabled: true,
    sellOnly: false,
    tick: tickAt("0.0142", assetIsToken0),
    ...over,
  };
}

export function facts(over: Partial<RuleFacts> = {}, pools: readonly RulePool[] = [pool()]): RuleFacts {
  return {
    chainId: 133,
    vault: VAULT,
    owner: "0x4444444444444444444444444444444444444444",
    guardian: null,
    epoch: 0n,
    now: NOW,
    quoteSymbol: "USDT",
    quoteDecimals: 6,
    maxTradeQuote: 500_000_000n,
    entriesPaused: false,
    pools,
    ...over,
  };
}

/** The pool's price at a tick, quote per asset unit, as a number (for tolerance checks only). */
export function numeric(tick: number, assetIsToken0: boolean): number {
  const p = priceAtTick(tick, assetIsToken0);
  return (Number(p.num) / Number(p.den)) * 1e12;
}
