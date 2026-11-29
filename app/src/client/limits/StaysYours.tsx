"use client";
/**
 * "How your money stays yours" (PRODUCT 4.6; `own-pod` Autopilot footer): four statements, each true of the deployed
 * code and linked to the verified source of the functions that make it true. They are checked against the contracts:
 * `MandateVault.withdraw` is `onlyOwner` and `VaultLedger.withdraw` pays `l.owner`; `tighten` reverts `NotAgent` for
 * anyone else and only narrows; `VaultAdmin.proposeMandate` queues a looser mandate for `LOOSEN_DELAY` and
 * `cancelLoosening` is `onlyOwnerOrGuardian`; `pause` and `revokeAgent` are `onlyOwnerOrGuardian` and
 * `VaultPricing.stopReason` fires `DeadMan` past `heartbeatTimeout`, which `stopOut` lets anyone act on while the
 * world price is fresh.
 */
import type { Lang } from "../../lib/i18n";
import { bi, type Facts } from "./shared";

interface Statement {
  readonly text: { en: string; ko: string };
  /** The contracts whose source shows it, by name as the deployment records them, with the functions to read. */
  readonly where: readonly { readonly contract: string; readonly fns: string }[];
}

export function StaysYours({ f, lang }: { f: Facts; lang: Lang }) {
  const wait =
    f.loosenDelay % 3_600 === 0
      ? bi(`${f.loosenDelay / 3_600} h`, `${f.loosenDelay / 3_600}시간`)
      : bi(`${Math.round(f.loosenDelay / 60)} min`, `${Math.round(f.loosenDelay / 60)}분`);
  const list: readonly Statement[] = [
    {
      text: bi(
        "Only you can take money out, and only to your own address, in every state, halted included.",
        "돈은 본인만, 본인 주소로만 꺼낼 수 있습니다. 중지 상태를 포함한 모든 상태에서 가능합니다.",
      ),
      where: [
        { contract: "MandateVault", fns: "withdraw" },
        { contract: "VaultLedger", fns: "withdraw" },
      ],
    },
    {
      text: bi(
        "The agent's key can only trade inside these limits. It cannot withdraw, and it can only ever make a limit tighter.",
        "에이전트 키는 이 한도 안에서만 거래할 수 있습니다. 출금할 수 없고, 한도는 더 엄격하게만 바꿀 수 있습니다.",
      ),
      where: [
        { contract: "MandateVault", fns: "tighten, swap" },
        { contract: "TradeGates", fns: "the trade gates" },
      ],
    },
    {
      text: bi(
        `Any loosening waits ${wait.en} on chain before it can apply, and you or the guardian can cancel it while it waits.`,
        `한도 완화는 적용 전 체인에서 ${wait.ko} 기다리며, 그동안 본인이나 가디언이 취소할 수 있습니다.`,
      ),
      where: [
        { contract: "VaultAdmin", fns: "proposeMandate, applyLoosening" },
        { contract: "MandateVault", fns: "cancelLoosening" },
      ],
    },
    {
      text: bi(
        "You or the guardian can halt the vault or revoke the agent's key at once. If the agent falls silent past its limit, anyone may close an open position while the world price is fresh.",
        "본인이나 가디언은 즉시 금고를 중지하거나 에이전트 키를 취소할 수 있습니다. 에이전트가 한도 넘게 응답이 없으면, 외부 가격이 최신일 때 누구나 열린 포지션을 닫을 수 있습니다.",
      ),
      where: [
        { contract: "MandateVault", fns: "pause, revokeAgent, stopOut" },
        { contract: "VaultPricing", fns: "stopReason" },
      ],
    },
  ];
  return (
    <section className="card stays-yours" aria-labelledby="stays-title">
      <h2 id="stays-title" className="controls-title">
        {lang === "en" ? "How your money stays yours" : "돈이 내 것으로 남는 방법"}
      </h2>
      <ol>
        {list.map((s) => (
          <li key={s.text.en}>
            <p>{s.text[lang]}</p>
            <p className="dm-source">
              {lang === "en" ? "Read it in the verified source: " : "검증된 소스에서 확인: "}
              {s.where.map((w, i) => {
                const href = f.sources[w.contract];
                return (
                  <span key={w.contract}>
                    {i > 0 ? " · " : ""}
                    {href === undefined ? (
                      `${w.contract} (${w.fns})`
                    ) : (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {w.contract} ({w.fns}) ↗
                      </a>
                    )}
                  </span>
                );
              })}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}
