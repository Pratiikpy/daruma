"use client";
/**
 * What a rule cost (X6, PRD T9): read when the owner opens it, from the chain, for the rule the gateway keeps. Each fill
 * against the vault's reference price and the whole amount against one swap, gas included; every fill linked, and the
 * command that recomputes the same figures from the record and the chain alone.
 */
import { useState } from "react";
import { explorerTx } from "../../lib/chains";
import type { Lang } from "../../lib/i18n";
import type { CostRow } from "../../lib/rules/cost";
import { bi, short } from "./shared";

const T = {
  title: bi("What it cost", "체결 비용"),
  reading: bi("Reading the fills from the chain…", "체인에서 체결 내역을 읽는 중…"),
  none: bi("No fill yet, so nothing has been paid.", "아직 체결이 없어 지불한 금액이 없습니다."),
  failed: bi("Could not read what it cost.", "비용을 읽지 못했습니다."),
  retry: bi("Read again", "다시 읽기"),
  how: bi(
    "Each fill is judged against the vault's reference price in the block before it, and the whole amount against one swap quoted in the block before the first fill. Gas is counted both ways.",
    "각 체결은 직전 블록의 금고 기준 가격과, 전체 금액은 첫 체결 직전 블록에서 한 번에 거래했을 때의 견적과 비교합니다. 가스는 양쪽 모두 포함합니다.",
  ),
  fills: bi("Fills", "체결"),
  check: bi("Check it yourself", "직접 확인하기"),
};

interface CostWire {
  readonly filled: boolean;
  readonly rows?: readonly CostRow[];
  readonly fills?: readonly { readonly block: number; readonly tx: `0x${string}` }[];
  readonly check?: string;
  readonly error?: { readonly message: string };
}

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "reading" }
  | { readonly kind: "ok"; readonly data: CostWire }
  | { readonly kind: "error"; readonly message: string };

export function RuleCost({ ruleId, chainId, lang }: { ruleId: string; chainId: number; lang: Lang }) {
  const [s, setS] = useState<State>({ kind: "idle" });

  async function read(): Promise<void> {
    setS({ kind: "reading" });
    try {
      const res = await fetch(`/api/rules/cost?rule=${ruleId}`, { cache: "no-store" });
      const data = (await res.json()) as CostWire;
      if (!res.ok || data.error !== undefined) setS({ kind: "error", message: data.error?.message ?? res.statusText });
      else setS({ kind: "ok", data });
    } catch (e) {
      setS({ kind: "error", message: (e as Error).message });
    }
  }

  return (
    <details
      className="rule-cost"
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open && s.kind === "idle") void read();
      }}
    >
      <summary>{T.title[lang]}</summary>
      {s.kind === "reading" && (
        <p className="reason" role="status">
          {T.reading[lang]}
        </p>
      )}
      {s.kind === "error" && (
        <p className="banner refuse" role="alert">
          {T.failed[lang]} {s.message}{" "}
          <button type="button" onClick={() => void read()}>
            {T.retry[lang]}
          </button>
        </p>
      )}
      {s.kind === "ok" && !s.data.filled && <p className="reason">{T.none[lang]}</p>}
      {s.kind === "ok" && s.data.filled && (
        <>
          <dl className="rule-rows">
            {(s.data.rows ?? []).map((row) => (
              <div key={row.key}>
                <dt>{row.label[lang]}</dt>
                <dd className="dm-figure">{row.value[lang]}</dd>
              </div>
            ))}
          </dl>
          <p className="dm-source">{T.how[lang]}</p>
          <p className="dm-source">
            {T.fills[lang]}:{" "}
            {(s.data.fills ?? []).map((x, k) => {
              const link = explorerTx(chainId, x.tx);
              return (
                <span key={x.tx}>
                  {k > 0 ? ", " : null}
                  {link === null ? (
                    short(x.tx)
                  ) : (
                    <a href={link} target="_blank" rel="noopener noreferrer">
                      {short(x.tx)} ↗
                    </a>
                  )}
                </span>
              );
            })}
          </p>
          {s.data.check !== undefined && (
            <p className="dm-source">
              {T.check[lang]}: <code>{s.data.check}</code>
            </p>
          )}
        </>
      )}
    </details>
  );
}
