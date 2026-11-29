"use client";
/**
 * The four controls in plain words (PRD C5, C5', C6): the owner writes a setting, gets a proposal card with every number
 * before and after, may adjust any of them, and approves it with their own wallet. A tightening is a signed message the
 * keeper carries (no gas, applied at once); anything looser is a transaction the vault queues for its delay. Nothing is
 * sent without the owner's wallet, and every refusal comes back as one plain sentence.
 */
import { useMemo, useState, type FormEvent } from "react";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import { explainRevert, sentence } from "../lib/controls/errors";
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
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly what: Bilingual }
  | { readonly kind: "done"; readonly what: Bilingual; readonly tx: Hex | null }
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
    en: "Looser somewhere: your wallet sends one transaction, and the vault waits before it can apply.",
    ko: "어딘가 완화됩니다. 지갑이 거래 하나를 보내고, 금고는 기다린 뒤 적용합니다.",
  },
  txRoute: { en: "Your wallet sends one transaction to the vault.", ko: "지갑이 금고에 거래 하나를 보냅니다." },
  looser: { en: "looser", ko: "완화" },
  noWallet: {
    en: "No wallet was found in this browser. Open this page in a wallet's browser or install one. Nothing was sent.",
    ko: "이 브라우저에서 지갑을 찾지 못했습니다. 지갑 브라우저에서 열거나 지갑을 설치하세요. 아무것도 보내지 않았습니다.",
  },
} as const;

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

function ethereum(): EIP1193Provider | null {
  return (globalThis as { ethereum?: EIP1193Provider }).ethereum ?? null;
}

/** Revert data anywhere in a viem error chain. */
function revertData(e: unknown): Hex | null {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d)) return d as Hex;
    if (d !== null && typeof d === "object" && typeof (d as { data?: unknown }).data === "string")
      return (d as { data: Hex }).data;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

function userRejected(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    if ((cur as { code?: unknown }).code === 4001) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function Controls() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [got, setGot] = useState<Proposed | null>(null);
  const [edits, setEdits] = useState<Partial<Record<Field, string>>>({});
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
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
      p.notes.filter((n) => !n.en.startsWith("This loosens")),
    );
  }, [got, edits]);

  async function onPropose(e: FormEvent) {
    e.preventDefault();
    if (text.trim().length === 0 || busy) return;
    setBusy(true);
    setPhase({ kind: "idle" });
    setEdits({});
    try {
      const res = await fetch("/api/controls/propose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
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
    const provider = ethereum();
    if (provider === null) return setPhase({ kind: "failed", what: T.noWallet });
    try {
      setPhase({ kind: "working", what: bi("Asking your wallet…", "지갑에 요청하는 중…") });
      const wallet = createWalletClient({ transport: custom(provider) });
      const [account] = await wallet.requestAddresses();
      if (account === undefined || getAddress(account) !== got.owner) {
        return setPhase({
          kind: "failed",
          what: bi(
            `The connected wallet ${account ?? "(none)"} is not this vault's owner (${got.owner}). Nothing was sent.`,
            `연결된 지갑 ${account ?? "(없음)"}은 이 금고의 소유자(${got.owner})가 아닙니다. 아무것도 보내지 않았습니다.`,
          ),
        });
      }
      if ((await wallet.getChainId()) !== got.sign.chainId) {
        await wallet.switchChain({ id: got.sign.chainId });
      }
      const chain = defineChain({
        id: got.sign.chainId,
        name: `HSK Chain ${got.sign.chainId}`,
        nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
        rpcUrls: { default: { http: [] } },
      });
      const pub = createPublicClient({ transport: custom(provider) });
      const ctx = { quoteDecimals: got.state.quoteDecimals, quoteSymbol: got.state.quoteSymbol };
      if (current.route.kind === "sign") {
        const signature = await wallet.signTypedData({ account, ...typedData(current.route.mandate, got.sign) });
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
      // the vault's answer first, so a refusal is explained before anything is signed
      try {
        await pub.call({ account, to: call.to, data: call.data });
      } catch (e) {
        const d = revertData(e);
        return setPhase({
          kind: "failed",
          what: d
            ? explainRevert(d, ctx)
            : bi("The vault would refuse this. Nothing was sent.", "금고가 거부합니다. 아무것도 보내지 않았습니다."),
        });
      }
      const hash = await wallet.sendTransaction({ account, chain, to: call.to, data: call.data });
      setPhase({ kind: "working", what: bi("Sent. Waiting for the block…", "보냈습니다. 블록을 기다리는 중…") });
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== "success")
        return setPhase({
          kind: "failed",
          what: bi(
            "The transaction was included but reverted; nothing changed.",
            "거래가 포함됐지만 되돌려졌습니다. 바뀐 것은 없습니다.",
          ),
        });
      setPhase({ kind: "done", what: doneText(current, got.state), tx: hash });
    } catch (e) {
      if (userRejected(e))
        return setPhase({
          kind: "failed",
          what: bi(
            "You declined in your wallet. Nothing was sent.",
            "지갑에서 거절했습니다. 아무것도 보내지 않았습니다.",
          ),
        });
      const d = revertData(e);
      setPhase({
        kind: "failed",
        what: d
          ? explainRevert(d, { quoteDecimals: got.state.quoteDecimals, quoteSymbol: got.state.quoteSymbol })
          : bi(
              `Your wallet reported: ${(e as Error).message.split("\n")[0]}`,
              `지갑이 알려 온 내용: ${(e as Error).message.split("\n")[0]}`,
            ),
      });
    }
  }

  async function follow(intentId: Hex, ctx: { quoteDecimals: number; quoteSymbol: string }) {
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const res = await fetch(`/api/controls/relay/${intentId}`);
      if (!res.ok) continue;
      const s = (await res.json()) as { state: string; reason: string | null; txHash: Hex | null };
      if (["INCLUDED", "SAFE", "FINAL"].includes(s.state)) {
        return setPhase({
          kind: "done",
          what: doneText(current as Extract<Proposal, { ok: true }>, (got as Proposed).state),
          tx: s.txHash,
        });
      }
      if (["REJECTED", "INCLUDED_REVERTED", "EXPIRED", "CANCELLED", "CONFLICT"].includes(s.state)) {
        const said = reasonSentence(s.reason ?? "", ctx);
        return setPhase({
          kind: "failed",
          what:
            said ??
            bi(
              `It was not applied (${s.state.toLowerCase()}). Nothing changed.`,
              `적용되지 않았습니다(${s.state.toLowerCase()}). 바뀐 것은 없습니다.`,
            ),
        });
      }
    }
    setPhase({
      kind: "failed",
      what: bi(
        "Still not included after three minutes; the live card shows when it is.",
        "3분이 지나도 포함되지 않았습니다. 포함되면 라이브 카드에 나타납니다.",
      ),
    });
  }

  const d = got
    ? { decimals: got.state.quoteDecimals, symbol: got.state.quoteSymbol }
    : { decimals: 18, symbol: "USDT" };
  return (
    <section className="card controls" aria-labelledby="controls-title">
      <h2 id="controls-title" className="controls-title">
        {lang === "en" ? "Change a setting" : "설정 바꾸기"}
      </h2>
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
            {current.notes.map((n) => (
              <li key={n.en}>{n[lang]}</li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="primary" onClick={onApprove} disabled={phase.kind === "working"}>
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
