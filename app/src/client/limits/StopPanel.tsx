"use client";
/**
 * Stopping (PRODUCT 4.6): Pause and Halt, each explained in one line, and a full stop that halts the vault and then,
 * if the owner asks, closes every open position (`ownerExit`, at no less than the minimum shown) and revokes the
 * agent's key. Pause and Halt are on the status strip of every page too; this is where their effect is spelt out.
 */
import { mandateVaultAbi } from "@daruma/abi";
import { useState } from "react";
import { encodeFunctionData, stringToHex } from "viem";
import { formatUnits } from "../../lib/card";
import type { Lang } from "../../lib/i18n";
import { ownerOnly, ownerOrGuardian } from "../wallet";
import { SendResult } from "./SendResult";
import { addr, bi, big, type Facts } from "./shared";
import { useSend, type Call } from "./useSend";
import { exitAtClick } from "../exitAtClick";
import { fullStopCalls } from "../../lib/exits/fullStop";

const T = {
  title: bi("Stopping", "멈추기"),
  pause: bi("Pause new trades", "신규 거래 멈춤"),
  pauseNote: bi(
    "No new buys; exits and stops keep working. The owner or the guardian; only the owner resumes.",
    "새 매수가 멈추고 청산과 손절은 계속됩니다. 소유자나 가디언이 할 수 있고, 재개는 소유자만 합니다.",
  ),
  halt: bi("Halt", "중지"),
  haltNote: bi(
    "Nothing trades at all until the owner resumes. Withdrawing still works.",
    "소유자가 재개할 때까지 아무것도 거래하지 않습니다. 출금은 됩니다.",
  ),
  full: bi("Stop everything", "전부 멈추기"),
  close: bi("and close every open position", "그리고 열린 포지션 모두 닫기"),
  revoke: bi("and revoke the agent's key", "그리고 에이전트 키 취소"),
  noPositions: bi("No open positions to close.", "닫을 열린 포지션이 없습니다."),
  atLeast: bi("for at least", "최소"),
  noQuote: bi(
    "cannot be priced just now, so it cannot be closed from here",
    "지금 가격을 알 수 없어 여기서 닫을 수 없습니다",
  ),
  stopNow: bi("Stop now", "지금 멈추기"),
  pausedDone: bi("New trades are paused.", "신규 거래를 멈췄습니다."),
  haltedDone: bi("The vault is halted.", "금고를 중지했습니다."),
  fullDone: bi("Stopped, as asked.", "요청대로 멈췄습니다."),
  already: bi("Already halted.", "이미 중지됨."),
  ownerOnly: bi(
    "Closing positions is the owner's alone; the guardian may halt and revoke.",
    "포지션 닫기는 소유자만 할 수 있습니다. 가디언은 중지와 키 취소를 할 수 있습니다.",
  ),
};

export function StopPanel({ f, lang, onDone }: { f: Facts; lang: Lang; onDone: () => void }) {
  const ctx = { quoteDecimals: f.quoteDecimals, quoteSymbol: f.quoteSymbol };
  const { state, run } = useSend(ctx, onDone);
  const [close, setClose] = useState(false);
  const [revoke, setRevoke] = useState(false);
  const vault = addr(f.vault);
  const owner = addr(f.owner);
  const guardian = f.guardian === null ? null : addr(f.guardian);
  const busy = state.kind === "working";
  const closable = f.positions.filter((p) => p.minOut !== null);

  const enc = {
    pause: encodeFunctionData({ abi: mandateVaultAbi, functionName: "pause" }),
    revoke: encodeFunctionData({ abi: mandateVaultAbi, functionName: "revokeAgent" }),
  };

  async function onPause() {
    await run(
      f.chainId,
      ownerOrGuardian(owner, guardian),
      async (c): Promise<Call[]> => [
        {
          to: vault,
          data: encodeFunctionData({
            abi: mandateVaultAbi,
            functionName: "pauseEntries",
            args: [stringToHex(c.account === owner ? "by the owner" : "by the guardian", { size: 32 })],
          }),
        },
      ],
      T.pausedDone,
    );
  }

  async function onHalt() {
    await run(f.chainId, ownerOrGuardian(owner, guardian), [{ to: vault, data: enc.pause }], T.haltedDone);
  }

  async function onFull() {
    if (!close && !revoke && f.paused) return;
    // read from the chain when pressed, never from this screen's reading: the order puts what cannot fail first, so the
    // vault is halted and the agent's key revoked before any exit is tried (F7 security review, M1)
    await run(
      f.chainId,
      close ? ownerOnly(owner) : ownerOrGuardian(owner, guardian),
      async (c): Promise<Call[]> => {
        const paused = await c.pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "paused" });
        const exits = close
          ? await Promise.all(closable.map((p) => exitAtClick(c.pub, f.chainId, vault, addr(p.asset), big(p.qty))))
          : [];
        // revoking clears the agent and any pending one; it never fails, so it is sent whether or not a key is seen
        return fullStopCalls(
          { paused, revoke },
          { pause: { to: vault, data: enc.pause }, revoke: { to: vault, data: enc.revoke } },
          exits.map((x) => ({ to: x.to, data: x.data })),
        );
      },
      T.fullDone,
    );
  }

  return (
    <section className="card stop-panel" aria-labelledby="stop-title">
      <h2 id="stop-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <div className="stop-row">
        <button
          type="button"
          className="pause"
          onClick={() => void onPause()}
          disabled={busy || f.entriesPaused || f.paused}
        >
          {T.pause[lang]}
        </button>
        <span>{T.pauseNote[lang]}</span>
      </div>
      <div className="stop-row">
        <button type="button" className="halt" onClick={() => void onHalt()} disabled={busy || f.paused}>
          {T.halt[lang]}
        </button>
        <span>{f.paused ? T.already[lang] : T.haltNote[lang]}</span>
      </div>
      <fieldset className="full-stop">
        <legend>{T.full[lang]}</legend>
        <label>
          <input
            type="checkbox"
            checked={close}
            onChange={(e) => setClose(e.target.checked)}
            disabled={closable.length === 0}
          />{" "}
          {T.close[lang]}
        </label>
        {f.positions.length === 0 ? (
          <p className="dm-source">{T.noPositions[lang]}</p>
        ) : (
          <ul className="dm-source">
            {f.positions.map((p) => (
              <li key={p.asset}>
                {formatUnits(big(p.qty), p.decimals, 4)} {p.symbol}{" "}
                {p.minOut === null
                  ? T.noQuote[lang]
                  : `${T.atLeast[lang]} ${formatUnits(big(p.minOut), f.quoteDecimals)} ${f.quoteSymbol}`}
                {p.impactBps === null
                  ? ""
                  : lang === "en"
                    ? `, moving the price ${(p.impactBps / 100).toFixed(2)}%`
                    : `, 가격 ${(p.impactBps / 100).toFixed(2)}% 이동`}
                {p.impactBps !== null && p.impactBps > f.mandate.maxImpactBps ? (
                  <strong className="risk">
                    {lang === "en"
                      ? ` ! more than the ${(f.mandate.maxImpactBps / 100).toFixed(2)}% your limits allow the agent on a trade`
                      : ` ! 한도가 에이전트 거래에 허용하는 ${(f.mandate.maxImpactBps / 100).toFixed(2)}% 초과`}
                  </strong>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <label>
          <input
            type="checkbox"
            checked={revoke}
            onChange={(e) => setRevoke(e.target.checked)}
            disabled={f.agent.key === null}
          />{" "}
          {T.revoke[lang]}
        </label>
        {close ? <p className="dm-source">{T.ownerOnly[lang]}</p> : null}
        <button
          type="button"
          className="halt"
          onClick={() => void onFull()}
          disabled={busy || (f.paused && !close && !(revoke && f.agent.key !== null))}
        >
          {T.stopNow[lang]}
        </button>
      </fieldset>
      <SendResult s={state} lang={lang} chainId={f.chainId} />
    </section>
  );
}
