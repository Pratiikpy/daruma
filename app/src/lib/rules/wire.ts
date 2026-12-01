/**
 * A rule across the wire. JSON has no bigint, so the amounts, the end time and the salt travel as decimal strings (the
 * gateway's own form, `gateway/src/http/intents.ts` `RuleSchema`), and a field that does not read is refused, not
 * guessed.
 */
import { getAddress } from "viem";
import type { RuleTerms } from "./types";

const FIELDS: readonly string[] = ["pool", "buy", "limitTick", "total", "maxPerFill", "minInterval", "expiry", "salt"];
const U256 = (1n << 256n) - 1n;
const U64 = (1n << 64n) - 1n;

export interface RuleWire {
  readonly pool: string;
  readonly buy: boolean;
  readonly limitTick: number;
  readonly total: string;
  readonly maxPerFill: string;
  readonly minInterval: number;
  readonly expiry: string;
  readonly salt: string;
}

export function ruleToWire(r: RuleTerms): RuleWire {
  return {
    pool: r.pool,
    buy: r.buy,
    limitTick: r.limitTick,
    total: r.total.toString(),
    maxPerFill: r.maxPerFill.toString(),
    minInterval: r.minInterval,
    expiry: r.expiry.toString(),
    salt: r.salt.toString(),
  };
}

function big(v: unknown, name: string, max: bigint): bigint {
  if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw new Error(`${name} is not a whole number`);
  const n = BigInt(v);
  if (n > max) throw new Error(`${name} is too large`);
  return n;
}

/** A rule from its wire form, every field checked for its type and range. */
export function ruleFromWire(w: unknown): RuleTerms {
  if (w === null || typeof w !== "object" || Array.isArray(w)) throw new Error("the rule is missing");
  const o = w as Record<string, unknown>;
  if (Object.keys(o).some((k) => !FIELDS.includes(k))) throw new Error("the rule has a field the vault does not");
  if (typeof o.pool !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(o.pool)) throw new Error("pool is not an address");
  if (typeof o.buy !== "boolean") throw new Error("buy is not true or false");
  const tick = o.limitTick;
  if (typeof tick !== "number" || !Number.isInteger(tick) || Math.abs(tick) > 887_272)
    throw new Error("limitTick is out of range");
  const gap = o.minInterval;
  if (typeof gap !== "number" || !Number.isInteger(gap) || gap < 0 || gap > 4_294_967_295)
    throw new Error("minInterval is out of range");
  return {
    pool: getAddress(o.pool.toLowerCase()),
    buy: o.buy,
    limitTick: tick,
    total: big(o.total, "total", U256),
    maxPerFill: big(o.maxPerFill, "maxPerFill", U256),
    minInterval: gap,
    expiry: big(o.expiry, "expiry", U64),
    salt: big(o.salt, "salt", U256),
  };
}
