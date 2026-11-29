/**
 * What the Limits screen's parts share: the facts as they arrive from the server, read back into the types the
 * libraries use, and the few ways a figure is written.
 */
import { getAddress, type Address, type Hex } from "viem";
import type { Mandate } from "../../lib/controls/mandate";
import { mandateFromWire } from "../../lib/controls/wire";
import type { Bilingual, Lang } from "../../lib/i18n";
import type { LimitsFacts } from "../../server/limits";
import type { Wire } from "../useLiveCard";

export type Facts = Wire<LimitsFacts>;

export const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export function mandateOf(f: Facts): Mandate {
  return mandateFromWire(f.mandate as unknown as Record<string, unknown>);
}

export const big = (s: string): bigint => BigInt(s);

export const addr = (s: string): Address => getAddress(s);

export const hex = (s: string): Hex => s as Hex;

/** A hash or address shortened for reading, the whole of it kept in the title and the link. */
export function short(s: string): string {
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** How long until `at`, in the largest whole unit that reads naturally. */
export function until(at: number, now: number, lang: Lang): string {
  const s = at - now;
  if (s <= 0) return lang === "en" ? "now" : "지금";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.ceil((s % 3_600) / 60);
  if (d > 0) return lang === "en" ? `in ${d} d ${h} h` : `${d}일 ${h}시간 뒤`;
  if (h > 0) return lang === "en" ? `in ${h} h ${m} min` : `${h}시간 ${m}분 뒤`;
  return lang === "en" ? `in ${m} min` : `${m}분 뒤`;
}

/** A date and time in UTC, the same for every reader. */
export function utc(t: number): string {
  return `${new Date(t * 1_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
