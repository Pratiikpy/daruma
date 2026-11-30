"use client";
/**
 * One proposal card (PRD C5, C5', C6): every number before and after, each adjustable, and approval with the owner's own
 * wallet. A tightening is a signed message the keeper carries (no gas, applied at once); anything looser, an asset or a
 * pause is a transaction the owner's wallet sends. Each card keeps its own adjustments and its own outcome, so approving
 * one card never approves another (Z7a).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import { sentence } from "../lib/controls/errors";
import { LABEL, read, show } from "../lib/controls/fields";
import { typedData, type Field, type Mandate, type SignTarget } from "../lib/controls/mandate";
import { mandateProposal, waitText, type Bilingual, type Proposal, type VaultState } from "../lib/controls/proposal";
import { walletCall } from "../lib/controls/calls";
import { toJson } from "../lib/controls/wire";
import { connect, failure, NO_WALLET, ownerOnly, ownerOrGuardian, provider, send } from "./wallet";

type Lang = "en" | "ko";
type Ok = Extract<Proposal, { ok: true }>;

/** What every card of one reading shares: the vault as read, and who may approve. */
export interface Reading {
  readonly lang: Lang;
  readonly state: VaultState;
  readonly sign: SignTarget;
  readonly owner: Address;
  readonly guardian: Address | null;
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly what: Bilingual }
  | { readonly kind: "done"; readonly what: Bilingual; readonly tx: Hex | null }
  /** Sent, and its outcome not yet known: never reported as done or as failed. */
  | { readonly kind: "pending"; readonly what: Bilingual; readonly tx: Hex | null }
  | { readonly kind: "failed"; readonly what: Bilingual };

const T = {
  approve: { en: "Approve with my wallet", ko: "내 지갑으로 승인" },
  dismiss: { en: "Dismiss", ko: "닫기" },
  setting: { en: "Setting", ko: "설정" },
  now: { en: "Now", ko: "지금" },
  after: { en: "After", ko: "변경 후" },
  signRoute: {
    en: "Tighter in every way: you sign a message (no gas), and it applies at once.",
    ko: "모든 면에서 더 엄격해집니다. 메시지에 서명하면(가스 없음) 바로 적용됩니다.",
  },
  queueRoute: {
    en: "Looser somewhere: your wallet sends one transaction, and the vault waits before it can apply; you can cancel it until then.",
    ko: "어딘가 완화됩니다. 지갑이 거래 하나를 보내고, 금고는 기다린 뒤 적용합니다. 그전까지 취소할 수 있습니다.",
  },
  txRoute: { en: "Your wallet sends one transaction to the vault.", ko: "지갑이 금고에 거래 하나를 보냅니다." },
  looser: { en: "looser", ko: "완화" },
} as const;

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** The gateway's states (gateway `journal.ts`): included on chain, or settled without the change. */
const APPLIED: ReadonlySet<string> = new Set(["INCLUDED", "SAFE", "FINAL"]);
const NOT_APPLIED: ReadonlySet<string> = new Set([
  "REJECTED",
  "INCLUDED_REVERTED",
  "FINAL_REVERTED",
  "EXPIRED_UNSENT",
  "CANCELLED",
]);

export function ProposalCard({
  reading,
  proposal,
  onChanged,
  onDismiss,
  takeFocus = false,
}: {
  reading: Reading;
  proposal: Ok;
  /**
   * The card answers the visitor's own request, and reviewing it is their next step: it takes the keyboard's focus
   * when it appears (from the composer, Tab would otherwise wrap round the whole page to reach it), and dismissing it
   * gives the focus back to where it was.
   */
  takeFocus?: boolean;
  /** Told when this card's change reached the vault. */
  onChanged: () => void;
  onDismiss: () => void;
}) {
  const lang = reading.lang;
  const cardRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!takeFocus) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cardRef.current?.focus();
  }, [takeFocus]);
  const dismiss = () => {
    const opener = openerRef.current;
    onDismiss();
    if (opener?.isConnected) opener.focus();
  };
  const [edits, setEdits] = useState<Partial<Record<Field, string>>>({});
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  // the answer to Approve sits under the card, often below the fold: it is brought into view as it changes, so the
  // press visibly does something (a screen reader already hears it, as a live status)
  const phaseRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    phaseRef.current?.scrollIntoView({ block: "nearest" });
  }, [phase.kind]);

  // the proposal again with the owner's adjustments: the same rules, so the route and the notes follow the numbers
  const current: Proposal = useMemo(() => {
    const p = proposal;
    if ((p.route.kind !== "sign" && p.route.kind !== "queue") || Object.keys(edits).length === 0) return p;
    const patch: Record<string, unknown> = {};
    for (const c of p.changes) patch[c.field] = c.to;
    const d = { decimals: reading.state.quoteDecimals, symbol: reading.state.quoteSymbol };
    for (const [f, raw] of Object.entries(edits) as [Field, string][]) {
      const v = read(f, raw, d);
      if (v === null)
        return {
          ok: false,
          reason: bi(
            `“${raw}” does not read as a value for ${LABEL[f].en}.`,
            `“${raw}”는 ${LABEL[f].ko} 값으로 읽히지 않습니다.`,
          ),
        };
      patch[f] = v;
    }
    return mandateProposal(
      reading.state,
      patch as Partial<Mandate>,
      p.title,
      // only the notes that do not depend on the numbers carry over; the rest are rebuilt for the edited ones
      p.notes.filter((n) => n.en.startsWith("These are suggested")),
    );
  }, [proposal, edits, reading.state]);

  async function onApprove() {
    if (!current.ok) return;
    if (provider() === null) return setPhase({ kind: "failed", what: NO_WALLET });
    const ctx = { quoteDecimals: reading.state.quoteDecimals, quoteSymbol: reading.state.quoteSymbol };
    try {
      setPhase({ kind: "working", what: bi("Asking your wallet…", "지갑에 요청하는 중…") });
      // the vault lets the guardian pause and stop an asset too; every other change is the owner's alone
      const who =
        current.route.kind === "pauseEntries" || current.route.kind === "disablePool"
          ? ownerOrGuardian(reading.owner, reading.guardian)
          : ownerOnly(reading.owner);
      const c = await connect(reading.sign.chainId, who);
      if ("en" in c) return setPhase({ kind: "failed", what: c });
      if (current.route.kind === "sign") {
        const signature = await c.wallet.signTypedData({
          account: c.account,
          ...typedData(current.route.mandate, reading.sign),
        });
        setPhase({ kind: "working", what: bi("Signed. Sending it to the chain…", "서명했습니다. 체인에 보내는 중…") });
        const res = await fetch("/api/controls/relay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: toJson({ mandate: current.route.mandate, deadline: reading.sign.deadline, signature }),
        });
        const j = (await res.json()) as { intentId?: Hex; error?: { message?: string; said?: Bilingual } };
        if (!res.ok && j.error?.said !== undefined) return setPhase({ kind: "failed", what: j.error.said });
        if (!res.ok || j.intentId === undefined) {
          return setPhase({
            kind: "failed",
            what: bi(
              `${j.error?.message ?? "The relay refused it."} Nothing was changed.`,
              `${j.error?.message ?? "릴레이가 거부했습니다."} 바뀐 것은 없습니다.`,
            ),
          });
        }
        return await follow(j.intentId, current, ctx);
      }
      const call = walletCall(current.route, reading.sign.vault);
      if (call === null) return;
      const out = await send(c, call, ctx, () =>
        setPhase({ kind: "working", what: bi("Sent. Waiting for the block…", "보냈습니다. 블록을 기다리는 중…") }),
      );
      if (out.ok === "pending") return setPhase({ kind: "pending", what: out.why, tx: out.tx });
      if (!out.ok) return setPhase({ kind: "failed", what: out.why });
      setPhase({ kind: "done", what: doneText(current, reading.state), tx: out.tx });
      onChanged();
    } catch (e) {
      setPhase({ kind: "failed", what: failure(e, ctx) });
    }
  }

  async function follow(intentId: Hex, approved: Ok, ctx: { quoteDecimals: number; quoteSymbol: string }) {
    let missing = 0;
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const res = await fetch(`/api/controls/relay/${intentId}`, { cache: "no-store" });
      if (!res.ok) continue;
      const s = (await res.json()) as { state: string; reason: string | null; txHash: Hex | null };
      if (APPLIED.has(s.state)) {
        onChanged();
        return setPhase({ kind: "done", what: doneText(approved, reading.state), tx: s.txHash });
      }
      if (NOT_APPLIED.has(s.state)) {
        const said = reasonSentence(s.reason ?? "", ctx);
        return setPhase({
          kind: "failed",
          what:
            said ??
            bi(
              `It was not applied (${s.state.toLowerCase().replace(/_/g, " ")}). Nothing changed.`,
              `적용되지 않았습니다(${s.state.toLowerCase().replace(/_/g, " ")}). 바뀐 것은 없습니다.`,
            ),
        });
      }
      // the relay may have timed out before the gateway recorded the call: if the gateway still has no such intent
      // after ten seconds, it never received it
      if (s.state === "NOT_FOUND" && ++missing >= 5) {
        return setPhase({
          kind: "failed",
          what: bi(
            "The gateway never received the signed change, so nothing was sent. Propose again to retry.",
            "게이트웨이가 서명된 변경을 받지 못해 아무것도 보내지 않았습니다. 다시 제안해 주세요.",
          ),
        });
      }
    }
    setPhase({
      kind: "pending",
      what: bi(
        "Not on chain after three minutes. It may still land: the live card shows the limits the vault holds.",
        "3분이 지나도 체인에 없습니다. 아직 반영될 수 있으니 라이브 카드에서 금고의 한도를 확인하세요.",
      ),
      tx: null,
    });
  }

  const d = { decimals: reading.state.quoteDecimals, symbol: reading.state.quoteSymbol };
  return (
    <>
      {!current.ok && (
        <p className="reason" role="status">
          {current.reason[lang]}
        </p>
      )}
      {current.ok && (
        <article className="proposal dm-enter" aria-label={current.title[lang]} ref={cardRef} tabIndex={-1}>
          <h3>{current.title[lang]}</h3>
          {current.changes.length > 0 && (
            <table className="changes">
              <thead>
                <tr>
                  <th scope="col">{T.setting[lang]}</th>
                  <th scope="col" className="r">
                    {T.now[lang]}
                  </th>
                  <th scope="col" className="r">
                    {T.after[lang]}
                  </th>
                </tr>
              </thead>
              <tbody>
                {current.changes.map((c) => (
                  <tr key={c.field}>
                    <th scope="row">
                      {LABEL[c.field][lang]}
                      {c.looser && <span className="looser"> · {T.looser[lang]}</span>}
                    </th>
                    <td className="r dm-figure" data-label={T.now[lang]}>
                      {show(c.field, c.from as never, d, lang)}
                    </td>
                    <td className="r" data-label={T.after[lang]}>
                      <input
                        className="dm-figure edit"
                        aria-label={`${LABEL[c.field][lang]}: ${T.after[lang]}`}
                        value={edits[c.field] ?? show(c.field, c.to as never, d, lang)}
                        onChange={(e) => setEdits({ ...edits, [c.field]: e.target.value })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="route">
            {current.route.kind === "sign"
              ? T.signRoute[lang]
              : current.route.kind === "queue"
                ? `${T.queueRoute[lang]} (${waitText(current.route.waitSeconds)[lang]})`
                : T.txRoute[lang]}
          </p>
          <ul className="notes">
            {current.notes
              // the route line above already says the vault waits; the note would repeat it
              .filter((n) => !n.en.startsWith("This loosens a limit"))
              .map((n) => (
                <li key={n.en}>{n[lang]}</li>
              ))}
          </ul>
          <div className="actions">
            <button
              type="button"
              className="primary"
              onClick={onApprove}
              disabled={phase.kind === "working" || phase.kind === "done" || phase.kind === "pending"}
            >
              {T.approve[lang]}
            </button>
            <button type="button" onClick={dismiss}>
              {T.dismiss[lang]}
            </button>
          </div>
        </article>
      )}
      {phase.kind !== "idle" && (
        <p className={`phase ${phase.kind}`} role="status" aria-live="polite" ref={phaseRef}>
          {phase.kind === "done" && (
            <span className="seal dm-stamp" aria-hidden="true">
              ✓
            </span>
          )}
          {phase.kind === "failed" && (
            <span className="seal" aria-hidden="true">
              ✕
            </span>
          )}
          {phase.what[lang]}
          {phase.kind === "done" && phase.tx && <span className="dm-source"> · tx {phase.tx.slice(0, 10)}…</span>}
        </p>
      )}
    </>
  );
}

/**
 * The gateway records the vault's refusal as `Name(arg, arg)` (gateway/src/engine/engine.ts `revertReason`): read back
 * into the same sentence, with its numbers.
 */
function reasonSentence(reason: string, ctx: { quoteDecimals: number; quoteSymbol: string }): Bilingual | null {
  const m = /([A-Z][A-Za-z0-9]+)\(([^)]*)\)/.exec(reason);
  if (m === null || m[1] === undefined) return null;
  const args = (m[2] ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  return sentence(m[1], args, ctx);
}

function doneText(p: Ok, s: VaultState): Bilingual {
  switch (p.route.kind) {
    case "sign":
      return bi(
        "Applied. The vault and the agent use the new limits from this block.",
        "적용했습니다. 이 블록부터 금고와 에이전트가 새 한도를 씁니다.",
      );
    case "queue":
    case "queuePool":
      return bi(
        `Queued. It can be applied after ${waitText(s.loosenDelay).en}; you can cancel it until then.`,
        `예약했습니다. ${waitText(s.loosenDelay).ko} 뒤에 적용할 수 있고, 그전까지 취소할 수 있습니다.`,
      );
    case "disablePool":
      return bi(
        "Done. No new buys of that asset from this block.",
        "완료했습니다. 이 블록부터 그 자산을 새로 사지 않습니다.",
      );
    case "pauseEntries":
      return bi(
        "Paused. No new positions are opened; exits keep working.",
        "멈췄습니다. 새 포지션을 열지 않으며 청산은 계속됩니다.",
      );
  }
}
