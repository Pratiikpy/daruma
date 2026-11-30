"use client";
/**
 * The changes the owner has queued and the vault has not applied yet (PRD C5'), read from the chain: what each changes,
 * when it can be applied, and the two things that can be done with it. Apply is offered once the vault would accept it,
 * to any wallet, as the vault allows; Cancel only to the owner. Hidden when nothing is queued.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getAddress, type Address, type Hex } from "viem";
import { LABEL, show } from "../lib/controls/fields";
import { stateText, type Queued } from "../lib/controls/queued";
import type { Bilingual } from "../lib/controls/proposal";
import { connect, failure, ownerOrGuardian, send } from "./wallet";
import { useLive } from "./LiveProvider";
import { isFresh } from "../lib/fresh";
import { afterLoad } from "./afterLoad";

type Lang = "en" | "ko";

interface Listing {
  readonly now: number;
  readonly owner: Address;
  readonly guardian: Address | null;
  readonly chainId: number;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly queued: readonly Queued[];
}

type Result = { readonly ok: boolean | "pending"; readonly text: Bilingual; readonly tx?: Hex | null } | null;

const POLL_MS = 15_000;
const BIG = new Set(["expiry", "maxTradeQuote", "dailyNotionalQuote", "dailyCostQuote"]);
const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** A queued item from the wire, its bigints read back. */
function revive(q: Record<string, unknown>): Queued {
  if (q.kind === "pool") return q as unknown as Queued;
  const changes = (q.changes as Record<string, unknown>[]).map((c) =>
    BIG.has(String(c.field)) ? { ...c, from: BigInt(c.from as string), to: BigInt(c.to as string) } : c,
  );
  return { ...(q as unknown as Queued), version: BigInt(q.version as string), changes } as unknown as Queued;
}

export function QueuedChanges({ lang, refresh }: { lang: Lang; refresh: number }) {
  const [list, setList] = useState<Listing | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<Result>(null);

  // while the page's own live stream says HSK Chain is not answering, the list is not asked for: the answer would be a
  // failed request, and the stream's own banner already says the chain is unreachable
  const { card, status, error } = useLive();
  // the stream's latest state, judged when each poll is due, not when this panel last rendered: once the chain stops
  // answering nothing renders the panel again, so a flag computed at render would stay "answering"
  const latest = useRef({ card, status, error });
  latest.current = { card, status, error };
  // answering means a fresh card: none on a cold start (the stream connects before the chain answers), and an old one
  // once the chain has stopped answering, by the same rule the card and the strip show
  const answering = isFresh(card, status, error, Math.floor(Date.now() / 1000));

  const load = useCallback(async () => {
    const l = latest.current;
    if (!isFresh(l.card, l.status, l.error, Math.floor(Date.now() / 1000))) return;
    try {
      const res = await fetch("/api/controls/queued", { cache: "no-store" });
      if (!res.ok) return;
      const j = (await res.json()) as Record<string, unknown>;
      setList({
        now: Number(j.now),
        owner: getAddress(j.owner as string),
        guardian: typeof j.guardian === "string" ? getAddress(j.guardian) : null,
        chainId: Number(j.chainId),
        quoteDecimals: Number(j.quoteDecimals),
        quoteSymbol: String(j.quoteSymbol),
        queued: (j.queued as Record<string, unknown>[]).map(revive),
      });
    } catch {
      // the chain is unreachable for now: the list keeps what it last read and the next poll tries again
    }
  }, []);

  useEffect(() => {
    const cancelFirst = afterLoad(() => void load());
    const id = setInterval(() => void load(), POLL_MS);
    return () => {
      cancelFirst();
      clearInterval(id);
    };
    // asked again as soon as the chain answers, not at the next poll
  }, [load, refresh, answering]);

  if (list === null || (list.queued.length === 0 && result === null)) return null;
  const d = { decimals: list.quoteDecimals, symbol: list.quoteSymbol };
  const ctx = { quoteDecimals: list.quoteDecimals, quoteSymbol: list.quoteSymbol };

  async function act(q: Queued, what: "apply" | "cancel") {
    if (list === null) return;
    setBusy(`${q.kind}:${what}`);
    setResult(null);
    try {
      // anyone may apply a ready change; only the owner or the guardian may cancel one
      const c = await connect(list.chainId, what === "cancel" ? ownerOrGuardian(list.owner, list.guardian) : null);
      if ("en" in c) return setResult({ ok: false, text: c });
      const out = await send(c, what === "apply" ? q.apply : q.cancel, ctx);
      if (out.ok === "pending") return setResult({ ok: "pending", text: out.why, tx: out.tx });
      if (!out.ok) return setResult({ ok: false, text: out.why });
      setResult({
        ok: true,
        tx: out.tx,
        text:
          what === "apply"
            ? bi(
                "Applied. The vault and the agent use it from this block.",
                "적용했습니다. 이 블록부터 금고와 에이전트가 사용합니다.",
              )
            : bi("Cancelled. The vault keeps its current settings.", "취소했습니다. 금고는 현재 설정을 유지합니다."),
      });
      await load();
    } catch (e) {
      setResult({ ok: false, text: failure(e, ctx) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="queued" aria-labelledby="queued-title">
      <h3 id="queued-title">{lang === "en" ? "Waiting to apply" : "적용 대기 중"}</h3>
      {list.queued.map((q) => {
        const title =
          q.kind === "mandate"
            ? lang === "en"
              ? `New limits, version ${q.version}`
              : `새 한도, 버전 ${q.version}`
            : lang === "en"
              ? `Trade ${q.symbol ?? q.pool} again`
              : `${q.symbol ?? q.pool} 거래 재개`;
        return (
          <article key={q.kind} className={`queued-item ${q.state}`} aria-label={title}>
            <p className="queued-what">{title}</p>
            {q.kind === "mandate" && q.changes.length > 0 && (
              <ul className="queued-changes">
                {q.changes.map((c) => (
                  <li key={c.field}>
                    <span>{LABEL[c.field][lang]}</span>{" "}
                    <span className="dm-figure">
                      {show(c.field, c.from as never, d, lang)} → {show(c.field, c.to as never, d, lang)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="queued-state">{stateText(q, list.now)[lang]}</p>
            <div className="actions">
              {q.state === "ready" && (
                <button type="button" className="primary" disabled={busy !== null} onClick={() => void act(q, "apply")}>
                  {busy === `${q.kind}:apply` ? "…" : lang === "en" ? "Apply now" : "지금 적용"}
                </button>
              )}
              <button type="button" disabled={busy !== null} onClick={() => void act(q, "cancel")}>
                {busy === `${q.kind}:cancel` ? "…" : lang === "en" ? "Cancel it" : "취소"}
              </button>
            </div>
          </article>
        );
      })}
      {result !== null && (
        <p
          className={`phase ${result.ok === "pending" ? "pending" : result.ok ? "done" : "failed"}`}
          role="status"
          aria-live="polite"
        >
          <span className={result.ok === true ? "seal dm-stamp" : "seal"} aria-hidden="true">
            {result.ok === "pending" ? "…" : result.ok ? "✓" : "✕"}
          </span>
          {result.text[lang]}
          {result.ok === true && result.tx && <span className="dm-source"> · tx {result.tx.slice(0, 10)}…</span>}
        </p>
      )}
    </section>
  );
}
