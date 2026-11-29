/**
 * The controls' values across the wire. JSON has no bigint, so the mandate's large fields and every amount travel as
 * decimal strings and are read back exactly; a field that does not read is refused rather than guessed.
 */
import type { Mandate } from "./mandate";
import type { AssetState, VaultState } from "./proposal";

const BIG: ReadonlySet<string> = new Set([
  "version",
  "expiry",
  "maxTradeQuote",
  "dailyNotionalQuote",
  "dailyCostQuote",
]);

/** JSON for anything holding bigints. */
export function toJson(x: unknown): string {
  return JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

const big = (v: unknown, name: string): bigint => {
  if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw new Error(`${name} is not a whole number`);
  return BigInt(v);
};

/** A mandate from its wire form, every field checked for its type. */
export function mandateFromWire(w: Record<string, unknown>): Mandate {
  if (w === null || typeof w !== "object" || Array.isArray(w)) throw new Error("the mandate is missing");
  const out: Record<string, unknown> = {};
  const fields = [
    "version",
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
  for (const f of fields) {
    const v = w[f];
    if (f === "closeOnHalt") {
      if (typeof v !== "boolean") throw new Error(`${f} is not true or false`);
      out[f] = v;
    } else if (BIG.has(f)) out[f] = big(v, f);
    else {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 4_294_967_295)
        throw new Error(`${f} is out of range`);
      out[f] = v;
    }
  }
  if (Object.keys(w).some((k) => !fields.includes(k))) throw new Error("the mandate has a field the vault does not");
  return out as unknown as Mandate;
}

/** The vault's state from its wire form (what the proposal route sends the browser, so it can re-propose edits). */
export function stateFromWire(w: Record<string, unknown>): VaultState {
  const assets = (w.assets as Record<string, unknown>[]).map(
    (a): AssetState => ({
      symbol: String(a.symbol),
      pool: a.pool as `0x${string}`,
      enabled: Boolean(a.enabled),
      sellOnly: Boolean(a.sellOnly),
      minLiquidity: big(a.minLiquidity, "minLiquidity"),
    }),
  );
  const q = w.queued as { version: string; at: number } | null;
  return {
    mandate: mandateFromWire(w.mandate as Record<string, unknown>),
    nav: w.nav === null ? null : big(w.nav, "nav"),
    quoteDecimals: Number(w.quoteDecimals),
    quoteSymbol: String(w.quoteSymbol),
    assets,
    loosenDelay: Number(w.loosenDelay),
    queued: q === null ? null : { version: big(q.version, "queued version"), at: Number(q.at) },
    entriesPaused: Boolean(w.entriesPaused),
  };
}
