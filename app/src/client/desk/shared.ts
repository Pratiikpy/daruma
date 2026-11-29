/** What the desk's parts share: the facts as they arrive from the server, and how a figure is written. */
import type { Bilingual } from "../../lib/i18n";
import type { DeskFacts } from "../../server/desk";
import type { Wire } from "../useLiveCard";

export type Facts = Wire<DeskFacts>;

export const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** Basis points as a signed percentage with two decimals. */
export function pctBps(bps: number, signed = false): string {
  const v = (bps / 100).toFixed(2);
  return signed && bps > 0 ? `+${v}%` : `${v}%`;
}

/** A decimal string (as the core writes it) rounded for reading, never re-parsed into a float for arithmetic. */
export function round(s: string, places: number): string {
  const n = Number(s);
  return Number.isFinite(n)
    ? n.toLocaleString("en-US", { maximumFractionDigits: places, minimumFractionDigits: places })
    : s;
}

export function dateUtc(t: number): string {
  return new Date(t * 1_000).toISOString().slice(0, 10);
}

export function timeUtc(t: number): string {
  return `${new Date(t * 1_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The asset a mainnet world symbol prices, as HSKSwap lists it. */
export const ASSET_OF: Readonly<Record<string, string>> = { HSK: "WHSK", ETH: "WETH", BTC: "WBTC" };
