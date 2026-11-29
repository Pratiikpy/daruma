"use client";
/**
 * The vault (PRODUCT 4.6): its address, each token's balance beside what its book says (a difference is called out),
 * the agent's key with its expiry and budget, and the owner's three actions: Deposit (approve, then deposit), Withdraw
 * (to the owner only, in every state, halted included), and Revoke the agent's key (the owner or the guardian).
 */
import { mandateVaultAbi } from "@daruma/abi";
import { useState } from "react";
import { encodeFunctionData, erc20Abi } from "viem";
import { formatUnits } from "../../lib/card";
import { explorerAddress } from "../../lib/chains";
import { toUnits } from "../../lib/controls/proposal";
import type { Lang } from "../../lib/i18n";
import { ownerOnly, ownerOrGuardian } from "../wallet";
import { SendResult } from "./SendResult";
import { addr, bi, big, short, until, utc, type Facts } from "./shared";
import { useSend, type Call } from "./useSend";

const T = {
  title: bi("Your vault", "나의 금고"),
  address: bi("Vault", "금고"),
  token: bi("Token", "토큰"),
  held: bi("In the vault", "금고 보유"),
  booked: bi("Booked", "장부"),
  yours: bi("In your wallet", "내 지갑"),
  drift: bi(
    "The balance differs from the vault's book: the vault stops buying until it is reconciled.",
    "잔고가 금고 장부와 다릅니다. 맞출 때까지 금고는 매수를 멈춥니다.",
  ),
  agent: bi("Agent key", "에이전트 키"),
  noAgent: bi("none: the agent cannot trade", "없음: 에이전트가 거래할 수 없습니다"),
  budget: bi("gas budget used", "가스 예산 사용"),
  pending: bi("a new key is queued, usable", "새 키가 대기 중, 사용 가능"),
  deposit: bi("Deposit", "입금"),
  withdraw: bi("Withdraw", "출금"),
  amount: bi("Amount", "금액"),
  all: bi("All", "전부"),
  revoke: bi("Revoke the agent key", "에이전트 키 취소"),
  revokeNote: bi(
    "At once: the agent can no longer trade, commit or send anything for this vault. The owner or the guardian may do it.",
    "즉시 적용: 에이전트는 이 금고에서 더 이상 거래나 커밋을 할 수 없습니다. 소유자나 가디언이 할 수 있습니다.",
  ),
  withdrawNote: bi(
    "To your own address only, and in every state, halted included.",
    "본인 주소로만, 중지 상태를 포함한 모든 상태에서 가능합니다.",
  ),
  depositDone: bi("Deposited; the vault's balance shows it.", "입금했습니다. 금고 잔고에 반영됩니다."),
  withdrawDone: bi("Withdrawn to your address.", "내 주소로 출금했습니다."),
  revokeDone: bi("The agent key is revoked.", "에이전트 키를 취소했습니다."),
  badAmount: bi("Write an amount above zero.", "0보다 큰 금액을 쓰세요."),
  tooMuch: bi("More than there is.", "가진 것보다 많습니다."),
};

export function VaultCard({ f, lang, onDone, now }: { f: Facts; lang: Lang; onDone: () => void; now: number }) {
  const ctx = { quoteDecimals: f.quoteDecimals, quoteSymbol: f.quoteSymbol };
  const { state, run } = useSend(ctx, onDone);
  const [token, setToken] = useState(f.tokens[0]?.token ?? "");
  const [amount, setAmount] = useState("");
  const [bad, setBad] = useState<{ en: string; ko: string } | null>(null);
  const vault = addr(f.vault);
  const owner = addr(f.owner);
  const t = f.tokens.find((x) => x.token === token) ?? f.tokens[0];
  const busy = state.kind === "working";
  const vaultLink = explorerAddress(f.chainId, vault);

  const parsed = (max: bigint): bigint | null => {
    if (t === undefined) return null;
    const v = toUnits(amount.trim().replace(/,/g, ""), t.decimals);
    if (v === null || v === 0n) return (setBad(T.badAmount), null);
    if (v > max) return (setBad(T.tooMuch), null);
    setBad(null);
    return v;
  };

  async function onDeposit() {
    if (t === undefined) return;
    const v = parsed(big(t.ownerBalance));
    if (v === null) return;
    const token = addr(t.token);
    await run(
      f.chainId,
      ownerOnly(owner),
      async (c): Promise<Call[]> => {
        // approve only when the vault may not already take this much, read from the chain through the wallet
        const allowance = await c.pub.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [c.account, vault],
        });
        const need = allowance < v;
        return [
          ...(need
            ? [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [vault, v] }) }]
            : []),
          { to: vault, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "deposit", args: [token, v] }) },
        ];
      },
      T.depositDone,
    );
  }

  async function onWithdraw() {
    if (t === undefined) return;
    const v = parsed(big(t.balance));
    if (v === null) return;
    await run(
      f.chainId,
      ownerOnly(owner),
      [
        {
          to: vault,
          data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "withdraw", args: [addr(t.token), v] }),
        },
      ],
      T.withdrawDone,
    );
  }

  async function onRevoke() {
    await run(
      f.chainId,
      ownerOrGuardian(owner, f.guardian === null ? null : addr(f.guardian)),
      [{ to: vault, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "revokeAgent" }) }],
      T.revokeDone,
    );
  }

  return (
    <section className="card vault-card" aria-labelledby="vault-title">
      <h2 id="vault-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p className="dm-source">
        {T.address[lang]}{" "}
        {vaultLink === null ? (
          f.vault
        ) : (
          <a href={vaultLink} target="_blank" rel="noopener noreferrer" title={f.vault}>
            {short(f.vault)} ↗
          </a>
        )}{" "}
        · chain {f.chainId}
      </p>
      <table className="balances">
        <thead>
          <tr>
            <th>{T.token[lang]}</th>
            <th className="r">{T.held[lang]}</th>
            <th className="r">{T.booked[lang]}</th>
            <th className="r">{T.yours[lang]}</th>
          </tr>
        </thead>
        <tbody>
          {f.tokens.map((x) => (
            <tr key={x.token}>
              <td>{x.symbol}</td>
              <td className="r dm-figure">{formatUnits(big(x.balance), x.decimals, 4)}</td>
              <td className="r dm-figure">{formatUnits(big(x.booked), x.decimals, 4)}</td>
              <td className="r dm-figure">{formatUnits(big(x.ownerBalance), x.decimals, 4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {f.tokens.some((x) => x.balance !== x.booked) ? <p className="banner risk">{T.drift[lang]}</p> : null}

      <div className="money-move">
        <label>
          <span className="label">{T.token[lang]}</span>
          <select value={token} onChange={(e) => setToken(e.target.value)}>
            {f.tokens.map((x) => (
              <option key={x.token} value={x.token}>
                {x.symbol}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="label">{T.amount[lang]}</span>
          <input
            value={amount}
            inputMode="decimal"
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={bad !== null}
            placeholder="0.0"
          />
        </label>
        <button type="button" onClick={() => void onDeposit()} disabled={busy}>
          {T.deposit[lang]}
        </button>
        <button type="button" onClick={() => void onWithdraw()} disabled={busy}>
          {T.withdraw[lang]}
        </button>
        <button
          type="button"
          className="quiet"
          onClick={() =>
            t !== undefined && setAmount(formatUnits(big(t.balance), t.decimals, t.decimals).replace(/,/g, ""))
          }
        >
          {T.all[lang]}
        </button>
      </div>
      <p className="dm-source">{T.withdrawNote[lang]}</p>
      {bad === null ? null : (
        <p className="lf-error" role="alert">
          {bad[lang]}
        </p>
      )}

      <div className="agent-row">
        <span className="label">{T.agent[lang]}</span>
        {f.agent.key === null ? (
          <span className="refuse">{T.noAgent[lang]}</span>
        ) : (
          <span className="dm-figure">
            <span title={f.agent.key}>{short(f.agent.key)}</span> · {utc(f.agent.expiry)} (
            {until(f.agent.expiry, now, lang)}) · {T.budget[lang]} {formatUnits(big(f.agent.spent), f.quoteDecimals)} /{" "}
            {formatUnits(big(f.agent.budget), f.quoteDecimals)} {f.quoteSymbol}
          </span>
        )}
        {f.agent.pendingKey === null ? null : (
          <span className="dm-source">
            {T.pending[lang]} {until(f.agent.changeAt, now, lang)}: {short(f.agent.pendingKey)}
          </span>
        )}
      </div>
      {f.agent.key === null && f.agent.pendingKey === null ? null : (
        <div className="revoke">
          <button type="button" className="halt" onClick={() => void onRevoke()} disabled={busy}>
            {T.revoke[lang]}
          </button>
          <span className="dm-source">{T.revokeNote[lang]}</span>
        </div>
      )}
      <SendResult s={state} lang={lang} chainId={f.chainId} />
    </section>
  );
}
