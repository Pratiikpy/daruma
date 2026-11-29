/**
 * The answer a route gives when HSK Chain's public RPC has asked the server to wait (Z7b): its own code, the seconds
 * until the next read, a `Retry-After` header, and a sentence in both languages. A route that must read the chain fresh
 * (a proposal's nonce, a relay's check) never answers from older state instead.
 */
import "server-only";
import { busyUntil } from "./rpcBusy";
import type { Bilingual } from "../lib/i18n";

export interface Busy {
  readonly code: "RPC_BUSY";
  readonly retryAfter: number;
  readonly until: string;
  readonly message: string;
  readonly said: Bilingual;
}

/** The busy answer for `e`, or null when `e` is some other failure. */
export function busyAnswer(e: unknown, now = Date.now()): Busy | null {
  const until = busyUntil(e);
  if (until === null) return null;
  const retryAfter = Math.max(1, Math.ceil((until - now) / 1000));
  const at = new Date(until).toISOString().slice(11, 19);
  const said = {
    en: `HSK Chain's public RPC asked us to wait ${retryAfter} s. Nothing was read or sent; try again at ${at} UTC.`,
    ko: `HSK Chain 공개 RPC가 ${retryAfter}초 기다려 달라고 했습니다. 아무것도 읽거나 보내지 않았습니다. ${at} UTC에 다시 시도해 주세요.`,
  };
  return { code: "RPC_BUSY", retryAfter, until: new Date(until).toISOString(), message: said.en, said };
}

/** A 503 carrying the busy answer and its `Retry-After`. */
export function busyResponse(b: Busy, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: b }), {
    status: 503,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "retry-after": String(b.retryAfter),
      ...extra,
    },
  });
}
