// Arbitrage (PRD T3, AR4): every arbitrage the vault's executor completed, from the chain's `Arbitraged` events. Each
// one borrowed the asset from one venue and repaid it from the other inside a single transaction, so the vault lent
// nothing; the profit it booked is in the event, and the transaction is the proof.
import { explorerAddress, explorerTx } from "../../lib/chains";
import { venueOf } from "../../lib/venues";
import type { Lang } from "../../lib/i18n";
import type { Arbitrage } from "../../server/arbitrages";
import type { Address } from "viem";
import { exact, readable } from "../../lib/figures";

const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usdt = readable;

function Venue({ chainId, pool }: { chainId: number; pool: Address }) {
  const name = venueOf(chainId, pool);
  return name === null ? (
    <Ref chainId={chainId} a={pool} />
  ) : (
    <>
      {name}
      <span className="dm-source block">
        <Ref chainId={chainId} a={pool} />
      </span>
    </>
  );
}

function Ref({ chainId, a, tx }: { chainId: number; a: string; tx?: boolean }) {
  const href = tx ? explorerTx(chainId, a as `0x${string}`) : explorerAddress(chainId, a as Address);
  return href === null ? (
    <code>{short(a)}</code>
  ) : (
    <a href={href} target="_blank" rel="noopener noreferrer">
      <code>{short(a)}</code>
    </a>
  );
}

export function ArbSection({
  chainId,
  executor,
  arbs,
  why,
  quoteSymbol,
  quoteDecimals,
  lang,
}: {
  chainId: number;
  executor: Address | null;
  arbs: readonly Arbitrage[] | null;
  why: string | null;
  quoteSymbol: string;
  quoteDecimals: number;
  lang: Lang;
}) {
  const title = lang === "en" ? "Arbitrage" : "차익거래";
  const total = (arbs ?? []).reduce((t, a) => t + a.profit, 0n);
  return (
    <section className="card" aria-labelledby="arb-title" data-testid="proof-arb">
      <h2 id="arb-title" className="controls-title">
        {title}
      </h2>
      {executor === null ? (
        <p className="empty">
          {lang === "en"
            ? "No arbitrage executor is deployed for this vault yet, so the agent takes no arbitrage here."
            : "이 볼트에는 아직 차익거래 실행기가 배포되지 않아, 에이전트가 여기서 차익거래를 하지 않습니다."}
        </p>
      ) : arbs === null ? (
        <p className="banner refuse">
          {lang === "en" ? "The executor's events could not be read" : "실행기의 이벤트를 읽지 못했습니다"}
          {why === null ? "" : ` (${why})`}
        </p>
      ) : arbs.length === 0 ? (
        <p className="empty">
          {lang === "en"
            ? "None yet. The agent weighs one every cycle and sends it only when the profit clears gas by half again; no gap has."
            : "아직 없습니다. 에이전트는 매 주기마다 검토하고, 이익이 가스의 1.5배를 넘을 때만 보냅니다. 그런 차이가 아직 없었습니다."}{" "}
          <span className="dm-source">
            {lang === "en" ? "executor" : "실행기"} <Ref chainId={chainId} a={executor} />
          </span>
        </p>
      ) : (
        <>
          <p className="lead">
            {lang === "en"
              ? `${arbs.length} completed, ${usdt(total, quoteDecimals)} ${quoteSymbol} booked in all. Each settled in one transaction; the vault lent nothing.`
              : `${arbs.length}건 완료, 총 ${usdt(total, quoteDecimals)} ${quoteSymbol} 적립. 각각 한 거래 안에서 정산되었고 볼트는 아무것도 빌려주지 않았습니다.`}
          </p>
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label={lang === "en" ? "Every arbitrage, by block" : "블록별 모든 차익거래"}
          >
            <table className="twin-table">
              <thead>
                <tr>
                  <th scope="col">{lang === "en" ? "Block" : "블록"}</th>
                  <th scope="col">{lang === "en" ? "Bought on" : "매수처"}</th>
                  <th scope="col">{lang === "en" ? "Sold on" : "매도처"}</th>
                  <th scope="col">{lang === "en" ? "In" : "투입"}</th>
                  <th scope="col">{lang === "en" ? "Profit" : "이익"}</th>
                  <th scope="col">{lang === "en" ? "Transaction" : "거래"}</th>
                </tr>
              </thead>
              <tbody>
                {arbs.map((a) => (
                  <tr key={a.tx}>
                    <th scope="row" className="dm-figure">
                      {a.block.toLocaleString("en-US")}
                    </th>
                    <td data-label={lang === "en" ? "Bought on" : "매수처"}>
                      <Venue chainId={chainId} pool={a.buyPool} />
                    </td>
                    <td data-label={lang === "en" ? "Sold on" : "매도처"}>
                      <Venue chainId={chainId} pool={a.sellPool} />
                    </td>
                    <td
                      className="dm-figure"
                      data-label={lang === "en" ? "In" : "투입"}
                      title={`${exact(a.amountIn, quoteDecimals)} ${quoteSymbol}`}
                    >
                      {usdt(a.amountIn, quoteDecimals)} {quoteSymbol}
                    </td>
                    <td
                      className="dm-figure gain"
                      data-label={lang === "en" ? "Profit" : "이익"}
                      title={`${exact(a.profit, quoteDecimals)} ${quoteSymbol}`}
                    >
                      +{usdt(a.profit, quoteDecimals)} {quoteSymbol}
                    </td>
                    <td data-label={lang === "en" ? "Transaction" : "거래"}>
                      <Ref chainId={chainId} a={a.tx} tx />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
