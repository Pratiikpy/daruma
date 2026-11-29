"use client";
/**
 * The four controls in plain words (PRD C5, C5', C6): the owner writes a setting, gets a proposal card with every number
 * before and after, may adjust any of them, and approves it with their own wallet. A tightening is a signed message the
 * keeper carries (no gas, applied at once); anything looser is a transaction the vault queues for its delay. Nothing is
 * sent without the owner's wallet, and every refusal comes back as one plain sentence.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { getAddress, type Address, type Hex } from "viem";
import { sentence } from "../lib/controls/errors";
import { connect, failure, NO_WALLET, ownerOnly, ownerOrGuardian, provider, send } from "./wallet";
import { QueuedChanges } from "./QueuedChanges";
import { LABEL, read, show } from "../lib/controls/fields";
import { typedData, type Field, type Mandate, type SignTarget } from "../lib/controls/mandate";
import { mandateProposal, waitText, type Bilingual, type Proposal, type VaultState } from "../lib/controls/proposal";
import { walletCall } from "../lib/controls/calls";
import { mandateFromWire, stateFromWire, toJson } from "../lib/controls/wire";

type Lang = "en" | "ko";

interface Proposed {
  readonly lang: Lang;
  readonly proposal: Proposal;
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
  placeholder: {
    en: "Say a setting: “max 25 a trade”, “be more careful”, “stop trading WBTC”",
    ko: "설정을 말해 주세요: “한 번에 25까지”, “더 조심해”, “WBTC 거래 그만”",
  },
  propose: { en: "Propose", ko: "제안 받기" },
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

/**
 * `request`, when given, is a setting the conversation read in the owner's words: the panel proposes it at once.
 * `embedded` puts the panel inside the conversation: no card of its own, no title and no input, so there is one place
 * to type.
 */
export function Controls({
  request,
  embedded = false,
  onChanged,
}: {
  /** Words from the conversation, or the limits form's change of named fields (`writeSetParam`) in the page's language. */
  request?: { readonly text?: string; readonly set?: string; readonly lang?: Lang; readonly n: number };
  embedded?: boolean;
  /** Told when a change reached the vault, so a screen showing the vault can read it again. */
  onChanged?: () => void;
} = {}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [got, setGot] = useState<Proposed | null>(null);
  const [edits, setEdits] = useState<Partial<Record<Field, string>>>({});
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  // bumped after any change the owner makes, so the queued list reads the vault again
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    if (changed > 0) onChanged?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tell once per change, not when the callback is recreated
  }, [changed]);
  const lang: Lang = got?.lang ?? (/[가-힣]/.test(text) ? "ko" : "en");

  // the proposal again with the owner's adjustments: the same rules, so the route and the notes follow the numbers
  const current: Proposal | null = useMemo(() => {
    if (got === null) return null;
    const p = got.proposal;
    if (!p.ok || (p.route.kind !== "sign" && p.route.kind !== "queue") || Object.keys(edits).length === 0) return p;
    const patch: Record<string, unknown> = {};
    for (const c of p.changes) patch[c.field] = c.to;
    const d = { decimals: got.state.quoteDecimals, symbol: got.state.quoteSymbol };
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
      got.state,
      patch as Partial<Mandate>,
      p.title,
      // only the notes that do not depend on the numbers carry over; the rest are rebuilt for the edited ones
      p.notes.filter((n) => n.en.startsWith("These are suggested")),
    );
  }, [got, edits]);

  async function onPropose(e: FormEvent) {
    e.preventDefault();
    await propose(text);
  }

  // a setting handed over by the conversation is proposed as soon as it arrives
  useEffect(() => {
    if (request?.set !== undefined) {
      void propose("", `set=${encodeURIComponent(request.set)}&lang=${request.lang ?? "en"}`);
    } else if (request?.text !== undefined && request.text.trim().length > 0) {
      setText(request.text);
      void propose(request.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- propose reads only state set here; run once per request
  }, [request?.n]);

  async function propose(text: string, query = `text=${encodeURIComponent(text)}`) {
    if ((text.trim().length === 0 && !query.startsWith("set=")) || busy) return;
    setBusy(true);
    setPhase({ kind: "idle" });
    setEdits({});
    // the card being replaced goes at once: an older proposal must never be approvable while the new one loads
    setGot(null);
    try {
      const res = await fetch(`/api/controls/propose?${query}`, { cache: "no-store" });
      const j = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error((j.error as { message?: string } | undefined)?.message ?? String(res.status));
      const s = j.sign as { chainId: number; vault: string; nonce: string; deadline: string };
      const proposal = j.proposal as Proposal & {
        route?: { mandate?: Record<string, unknown>; minLiquidity?: string };
      };
      setGot({
        lang: j.lang as Lang,
        proposal: reviveProposal(proposal),
        state: stateFromWire(j.state as Record<string, unknown>),
        sign: { chainId: s.chainId, vault: getAddress(s.vault), nonce: BigInt(s.nonce), deadline: BigInt(s.deadline) },
        owner: getAddress(j.owner as string),
        guardian: typeof j.guardian === "string" ? getAddress(j.guardian) : null,
      });
    } catch (err) {
      setGot(null);
      setPhase({
        kind: "failed",
        what: bi(
          `I could not read the vault: ${(err as Error).message}. Nothing was sent.`,
          `금고를 읽지 못했습니다: ${(err as Error).message}. 아무것도 보내지 않았습니다.`,
        ),
      });
    } finally {
      setBusy(false);
    }
  }

  async function onApprove() {
    if (got === null || current === null || !current.ok) return;
    if (provider() === null) return setPhase({ kind: "failed", what: NO_WALLET });
    const ctx = { quoteDecimals: got.state.quoteDecimals, quoteSymbol: got.state.quoteSymbol };
    try {
      setPhase({ kind: "working", what: bi("Asking your wallet…", "지갑에 요청하는 중…") });
      // the vault lets the guardian pause and stop an asset too; every other change is the owner's alone
      const who =
        current.route.kind === "pauseEntries" || current.route.kind === "disablePool"
          ? ownerOrGuardian(got.owner, got.guardian)
          : ownerOnly(got.owner);
      const c = await connect(got.sign.chainId, who);
      if ("en" in c) return setPhase({ kind: "failed", what: c });
      if (current.route.kind === "sign") {
        const signature = await c.wallet.signTypedData({
          account: c.account,
          ...typedData(current.route.mandate, got.sign),
        });
        setPhase({ kind: "working", what: bi("Signed. Sending it to the chain…", "서명했습니다. 체인에 보내는 중…") });
        const res = await fetch("/api/controls/relay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: toJson({ mandate: current.route.mandate, deadline: got.sign.deadline, signature }),
        });
        const j = (await res.json()) as { intentId?: Hex; error?: { message?: string } };
        if (!res.ok || j.intentId === undefined) {
          return setPhase({
            kind: "failed",
            what: bi(
              `${j.error?.message ?? "The relay refused it."} Nothing was changed.`,
              `${j.error?.message ?? "릴레이가 거부했습니다."} 바뀐 것은 없습니다.`,
            ),
          });
        }
        return await follow(j.intentId, ctx);
      }
      const call = walletCall(current.route, got.sign.vault);
      if (call === null) return;
      const out = await send(c, call, ctx, () =>
        setPhase({ kind: "working", what: bi("Sent. Waiting for the block…", "보냈습니다. 블록을 기다리는 중…") }),
      );
      if (out.ok === "pending") return setPhase({ kind: "pending", what: out.why, tx: out.tx });
      if (!out.ok) return setPhase({ kind: "failed", what: out.why });
      setPhase({ kind: "done", what: doneText(current, got.state), tx: out.tx });
      setChanged((n) => n + 1);
    } catch (e) {
      setPhase({ kind: "failed", what: failure(e, ctx) });
    }
  }

  async function follow(intentId: Hex, ctx: { quoteDecimals: number; quoteSymbol: string }) {
    let missing = 0;
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const res = await fetch(`/api/controls/relay/${intentId}`, { cache: "no-store" });
      if (!res.ok) continue;
      const s = (await res.json()) as { state: string; reason: string | null; txHash: Hex | null };
      if (APPLIED.has(s.state)) {
        setChanged((n) => n + 1);
        return setPhase({
          kind: "done",
          what: doneText(current as Extract<Proposal, { ok: true }>, (got as Proposed).state),
          tx: s.txHash,
        });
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

  const d = got
    ? { decimals: got.state.quoteDecimals, symbol: got.state.quoteSymbol }
    : { decimals: 18, symbol: "USDT" };
  return (
    <section className={embedded ? "controls embedded" : "card controls"} aria-labelledby="controls-title">
      <h2 id="controls-title" className={embedded ? "sr-only" : "controls-title"}>
        {lang === "en" ? "Change a setting" : "설정 바꾸기"}
      </h2>
      {!embedded && (
        <form onSubmit={onPropose} className="ask">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={280}
            placeholder={T.placeholder[lang]}
            aria-label={T.placeholder[lang]}
            lang={lang}
          />
          <button type="submit" disabled={busy || text.trim().length === 0}>
            {busy ? "…" : T.propose[lang]}
          </button>
        </form>
      )}

      {current !== null && !current.ok && (
        <p className="reason" role="status">
          {current.reason[lang]}
        </p>
      )}

      {got !== null && current !== null && current.ok && (
        <article className="proposal dm-enter" aria-label={current.title[lang]}>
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
                    <td className="r dm-figure">{show(c.field, c.from as never, d, lang)}</td>
                    <td className="r">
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
            <button type="button" onClick={() => (setGot(null), setPhase({ kind: "idle" }))}>
              {T.dismiss[lang]}
            </button>
          </div>
        </article>
      )}

      {phase.kind !== "idle" && (
        <p className={`phase ${phase.kind}`} role="status" aria-live="polite">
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

      <QueuedChanges lang={lang} refresh={changed} />
    </section>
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

function doneText(p: Extract<Proposal, { ok: true }>, s: VaultState): Bilingual {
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

/** A proposal from the wire: the mandate in a route back to bigints. */
function reviveProposal(
  p: Proposal & { route?: { mandate?: Record<string, unknown>; minLiquidity?: string } },
): Proposal {
  if (!p.ok) return p;
  const route = p.route as unknown as Record<string, unknown>;
  const revived = {
    ...route,
    ...(route.mandate ? { mandate: mandateFromWire(route.mandate as Record<string, unknown>) } : {}),
    ...(route.minLiquidity !== undefined ? { minLiquidity: BigInt(route.minLiquidity as string) } : {}),
  };
  const big = new Set(["expiry", "maxTradeQuote", "dailyNotionalQuote", "dailyCostQuote"]);
  return {
    ...p,
    route: revived as Proposal extends { route: infer R } ? R : never,
    changes: p.changes.map((c) =>
      big.has(c.field) ? { ...c, from: BigInt(c.from as unknown as string), to: BigInt(c.to as unknown as string) } : c,
    ),
  };
}
