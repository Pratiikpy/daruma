"use client";
/**
 * One owner action sent from the Limits screen: connect the wallet as the right account, send each call in turn (each
 * simulated against the vault first, by `send`), stop at the first that does not land, and say what happened. The
 * screen reads the vault again after a success.
 */
import { useState } from "react";
import type { Address, Hex } from "viem";
import type { Bilingual } from "../../lib/i18n";
import { connect, failure, send, type Connected, type Who } from "../wallet";
import { bi } from "./shared";

export interface Call {
  readonly to: Address;
  readonly data: Hex;
}

export type SendState =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly what: Bilingual }
  | { readonly kind: "done"; readonly what: Bilingual; readonly txs: readonly Hex[] }
  | { readonly kind: "pending"; readonly what: Bilingual }
  | { readonly kind: "failed"; readonly what: Bilingual };

export function useSend(ctx: { quoteDecimals: number; quoteSymbol: string }, onDone: () => void) {
  const [state, setState] = useState<SendState>({ kind: "idle" });

  async function run(
    chainId: number,
    who: Who,
    calls: readonly Call[] | ((c: Connected) => Promise<readonly Call[]>),
    done: Bilingual,
  ): Promise<void> {
    setState({ kind: "working", what: bi("Asking your wallet…", "지갑에 요청하는 중…") });
    try {
      const c = await connect(chainId, who);
      if ("en" in c) return setState({ kind: "failed", what: c });
      const list = typeof calls === "function" ? await calls(c) : calls;
      const txs: Hex[] = [];
      for (const [i, call] of list.entries()) {
        if (list.length > 1)
          setState({
            kind: "working",
            what: bi(
              `Step ${i + 1} of ${list.length}: asking your wallet…`,
              `${list.length}단계 중 ${i + 1}단계: 지갑에 요청하는 중…`,
            ),
          });
        const out = await send(c, call, ctx);
        if (out.ok === "pending") return setState({ kind: "pending", what: out.why });
        if (out.ok === false) {
          const sentBefore =
            i === 0
              ? null
              : bi(
                  ` ${i} of ${list.length} steps had already landed.`,
                  ` ${list.length}단계 중 ${i}단계는 이미 반영됐습니다.`,
                );
          return setState({
            kind: "failed",
            what: sentBefore === null ? out.why : bi(out.why.en + sentBefore.en, out.why.ko + sentBefore.ko),
          });
        }
        if (out.tx !== null) txs.push(out.tx);
      }
      setState({ kind: "done", what: done, txs });
      onDone();
    } catch (e) {
      setState({ kind: "failed", what: failure(e, ctx) });
    }
  }

  return { state, run, reset: () => setState({ kind: "idle" }) };
}
