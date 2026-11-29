"use client";
/** What an owner action came to, with each transaction linked on the explorer. */
import { explorerTx } from "../../lib/chains";
import type { Lang } from "../../lib/i18n";
import { short } from "./shared";
import type { SendState } from "./useSend";

export function SendResult({ s, lang, chainId }: { s: SendState; lang: Lang; chainId: number }) {
  if (s.kind === "idle") return null;
  const cls =
    s.kind === "done" ? "done" : s.kind === "failed" ? "failed" : s.kind === "pending" ? "pending" : "working";
  return (
    <p className={`phase ${cls}`} role="status">
      {s.what[lang]}
      {s.kind === "done"
        ? s.txs.map((tx) => {
            const href = explorerTx(chainId, tx);
            return href === null ? null : (
              <a key={tx} href={href} target="_blank" rel="noopener noreferrer">
                {" "}
                {short(tx)} ↗
              </a>
            );
          })
        : null}
    </p>
  );
}
