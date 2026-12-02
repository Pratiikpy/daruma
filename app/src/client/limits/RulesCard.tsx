"use client";
/**
 * Your rules (HUMAN 14): every rule the owner signed, in the words it was signed in, with what the vault has counted of it,
 * its state, and what can still be done. Cancel stops one rule for good (`cancelRule`); "Stop every rule" (`revokeAllRules`)
 * voids every rule signed so far, including any this list cannot show, and asks first. Both are the owner's wallet
 * sending one transaction (the guardian may too: it can only ever stop trading). The list is read from the gateway and the
 * vault, on every visit and every half minute, and again after anything that changes a rule.
 */
import { mandateVaultAbi } from "@daruma/abi";
import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, type Hex } from "viem";
import type { Bilingual, Lang } from "../../lib/i18n";
import { RULES_CHANGED } from "../../lib/rules/events";
import { stateText, type RuleItem } from "../../lib/rules/view";
import { ownerOrGuardian } from "../wallet";
import { RuleCost } from "./RuleCost";
import { SendResult } from "./SendResult";
import { addr, bi, type Facts } from "./shared";
import { useSend } from "./useSend";

const REFRESH_MS = 30_000;

const T = {
  title: bi("Your rules", "내 규칙"),
  lead: bi(
    "Orders you signed once with a price limit. The agent carries them out when the pool is inside your limit, and the vault checks every fill. Say a new one in chat, for example “buy 20 USDT of WHSK under 0.015”.",
    "가격 한도를 걸고 한 번 서명한 주문입니다. 풀 가격이 한도 안에 들어오면 에이전트가 체결하고, 금고가 체결마다 확인합니다. 새 규칙은 대화에서 말하세요. 예: “WHSK를 0.015 이하에서 20 USDT 매수”.",
  ),
  loading: bi("Reading your rules…", "규칙을 읽는 중…"),
  empty: bi(
    "No rules yet. Say one in chat, for example “buy 20 USDT of WHSK under 0.015” or “sell 0.05 WHSK above 70”.",
    "아직 규칙이 없습니다. 대화에서 말해 보세요. 예: “WHSK를 0.015 이하에서 20 USDT 매수”, “70 이상에서 0.05 WHSK 매도”.",
  ),
  failed: bi("Could not read your rules.", "규칙을 읽지 못했습니다."),
  lastShown: bi("The last list read is shown.", "마지막으로 읽은 목록을 보여 줍니다."),
  retry: bi("Read again", "다시 읽기"),
  cancel: bi("Cancel this rule", "이 규칙 취소"),
  terms: bi("Terms", "조건"),
  said: bi("You said", "말씀하신 내용"),
  stopAll: bi("Stop every rule", "모든 규칙 멈추기"),
  confirm: bi(
    "This voids every rule you have signed so far, including any this list cannot show. Rules you sign afterwards are not affected. Your wallet sends one transaction.",
    "지금까지 서명한 모든 규칙을 무효로 합니다. 이 목록에 보이지 않는 규칙도 포함됩니다. 이후에 서명하는 규칙에는 영향이 없습니다. 지갑이 거래 하나를 보냅니다.",
  ),
  yes: bi("Yes, stop every rule", "네, 모든 규칙 멈추기"),
  keep: bi("Keep my rules", "규칙 유지"),
  cancelled: bi("Cancelled. This rule will not trade again.", "취소했습니다. 이 규칙은 더 이상 거래하지 않습니다."),
  stopped: bi(
    "Done. Every rule signed until now is stopped, and none will trade again.",
    "완료했습니다. 지금까지 서명한 모든 규칙이 중지되어 더 이상 거래하지 않습니다.",
  ),
};

interface RulesWire {
  readonly now: number;
  readonly rules: readonly RuleItem[];
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly data: RulesWire }
  | { readonly kind: "error"; readonly what: Bilingual; readonly last: RulesWire | null };

export function RulesCard({ f, lang }: { f: Facts; lang: Lang }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [confirming, setConfirming] = useState(false);
  const last = useRef<RulesWire | null>(null);

  const read = useCallback(async () => {
    try {
      const res = await fetch("/api/rules", { cache: "no-store" });
      const j = (await res.json()) as { error?: { message?: string; said?: Bilingual } } & Partial<RulesWire>;
      if (!res.ok || !Array.isArray(j.rules)) {
        const what =
          j.error?.said ??
          bi(
            `${j.error?.message ?? `The app answered ${res.status}`}.`,
            `${j.error?.message ?? `앱이 ${res.status}로 답했습니다`}.`,
          );
        return setLoad({ kind: "error", what, last: last.current });
      }
      last.current = { now: j.now ?? 0, rules: j.rules };
      setLoad({ kind: "ok", data: last.current });
    } catch (e) {
      setLoad({
        kind: "error",
        what: bi(`${(e as Error).message}.`, `${(e as Error).message}.`),
        last: last.current,
      });
    }
  }, []);

  useEffect(() => {
    void read();
    const every = setInterval(() => {
      if (document.visibilityState === "visible") void read();
    }, REFRESH_MS);
    const onChanged = () => void read();
    window.addEventListener(RULES_CHANGED, onChanged);
    return () => {
      clearInterval(every);
      window.removeEventListener(RULES_CHANGED, onChanged);
    };
  }, [read]);

  const ctx = { quoteDecimals: f.quoteDecimals, quoteSymbol: f.quoteSymbol };
  const { state, run } = useSend(ctx, () => void read());
  const vault = addr(f.vault);
  const who = ownerOrGuardian(addr(f.owner), f.guardian === null ? null : addr(f.guardian));
  const working = state.kind === "working";

  async function onCancel(ruleId: Hex) {
    await run(
      f.chainId,
      who,
      [{ to: vault, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "cancelRule", args: [ruleId] }) }],
      T.cancelled,
    );
  }

  async function onStopAll() {
    setConfirming(false);
    await run(
      f.chainId,
      who,
      [{ to: vault, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "revokeAllRules" }) }],
      T.stopped,
    );
  }

  const shown = load.kind === "ok" ? load.data : load.kind === "error" ? load.last : null;
  return (
    <section className="card rules-card" aria-labelledby="rules-title">
      <h2 id="rules-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p className="rule-lead">{T.lead[lang]}</p>
      {load.kind === "loading" && (
        <p className="phase pending" role="status">
          {T.loading[lang]}
        </p>
      )}
      {load.kind === "error" && (
        <p className="banner refuse" role="alert">
          {T.failed[lang]} {load.what[lang]} {load.last === null ? null : T.lastShown[lang]}{" "}
          <button type="button" onClick={() => void read()}>
            {T.retry[lang]}
          </button>
        </p>
      )}
      {shown !== null && shown.rules.length === 0 && load.kind === "ok" && <p className="reason">{T.empty[lang]}</p>}
      {shown !== null && shown.rules.length > 0 && (
        <ul className="rule-list">
          {shown.rules.map((r) => (
            <li key={r.ruleId} className={`rule-item state-${r.state}`}>
              <div className="rule-head">
                <strong>{r.title[lang]}</strong>
                <span className={`rule-state ${r.state}`}>{stateText(r)[lang]}</span>
              </div>
              <p className="rule-words">{r.words[lang]}</p>
              <div
                className="rule-bar"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={r.progressPct}
                aria-label={r.progress[lang]}
              >
                <span style={{ width: `${r.progressPct}%` }} />
              </div>
              <p className="dm-figure rule-progress">{r.progress[lang]}</p>
              <details>
                <summary>{T.terms[lang]}</summary>
                <dl className="rule-rows">
                  {r.rows.map((row) => (
                    <div key={row.key}>
                      <dt>{row.label[lang]}</dt>
                      <dd className="dm-figure">{row.value[lang]}</dd>
                    </div>
                  ))}
                </dl>
                {r.text.length > 0 && (
                  <p className="dm-source">
                    {T.said[lang]}: “{r.text}”
                  </p>
                )}
                <p className="dm-source dm-figure" title={r.ruleId}>
                  {r.ruleId.slice(0, 10)}…{r.ruleId.slice(-8)}
                </p>
              </details>
              {r.hasFills && <RuleCost ruleId={r.ruleId} chainId={f.chainId} lang={lang} />}
              {r.canCancel && (
                <div className="actions">
                  <button type="button" className="halt" disabled={working} onClick={() => void onCancel(r.ruleId)}>
                    {T.cancel[lang]}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="rule-stop">
        {confirming ? (
          <div className="full-stop" role="alertdialog" aria-labelledby="rules-confirm">
            <p id="rules-confirm">{T.confirm[lang]}</p>
            <div className="actions">
              <button type="button" className="halt" disabled={working} onClick={() => void onStopAll()}>
                {T.yes[lang]}
              </button>
              <button type="button" onClick={() => setConfirming(false)}>
                {T.keep[lang]}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="halt" disabled={working} onClick={() => setConfirming(true)}>
            {T.stopAll[lang]}
          </button>
        )}
      </div>
      <SendResult s={state} lang={lang} chainId={f.chainId} />
    </section>
  );
}
