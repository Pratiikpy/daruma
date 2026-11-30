"use client";
/**
 * Positions (PRODUCT 4.4 item 4): each holding at both marks with its profit and loss, stop, age, and Close per row
 * plus Close all. Closing is the owner's `ownerExit`, which the vault allows in any state; the confirmation states what
 * selling would bring now (QuoterV2), how far it moves the pool's price, and the least the vault will accept (the quote
 * less the mandate's exit slippage), before anything is sent.
 */
import { mandateVaultAbi } from "@daruma/abi";
import { useState } from "react";
import { encodeFunctionData, getAddress } from "viem";
import { formatPrice, formatUnits, type Price } from "../../lib/card";
import type { Lang } from "../../lib/i18n";
import { SendResult } from "../limits/SendResult";
import { useSend, type Call } from "../limits/useSend";
import { useLive } from "../LiveProvider";
import type { Wire } from "../useLiveCard";
import { ownerOnly } from "../wallet";
import { bi, type Facts } from "./shared";
import { readTag } from "../../lib/mode";
import { exitAtClick } from "../exitAtClick";

const T = {
  // the scrolling region inside the section is named apart from it: two landmarks must not share a name
  table: bi("Positions table, scrolls sideways", "포지션 표, 옆으로 스크롤"),
  title: bi("Positions", "포지션"),
  none: bi("No open positions.", "열린 포지션이 없습니다."),
  asset: bi("Asset", "자산"),
  held: bi("Amount", "수량"),
  cost: bi("Average cost", "평균 단가"),
  pool: bi("Pool price", "풀 가격"),
  world: bi("World price", "외부 가격"),
  pnl: bi("Profit and loss", "손익"),
  stop: bi("Stop", "손절가"),
  age: bi("Age", "보유 기간"),
  close: bi("Close", "닫기"),
  closeAll: bi("Close all", "모두 닫기"),
  confirm: bi("Sell now?", "지금 팔까요?"),
  yes: bi("Sell", "팔기"),
  no: bi("Cancel", "취소"),
  noQuote: bi(
    "It cannot be priced just now, so it cannot be closed from here. Nothing was sent.",
    "지금 가격을 알 수 없어 여기서 닫을 수 없습니다. 아무것도 보내지 않았습니다.",
  ),
  done: bi("Sold; the vault shows it from this block.", "팔았습니다. 이 블록부터 금고에 반영됩니다."),
  stale: bi("stale", "오래됨"),
  note: bi(
    "Close states the expected proceeds and price impact before anything is sent. Only the owner's wallet can close.",
    "닫기는 보내기 전에 예상 금액과 가격 영향을 알려 줍니다. 소유자 지갑만 닫을 수 있습니다.",
  ),
};

const price = (p: Wire<Price>): Price => ({ num: BigInt(p.num), den: BigInt(p.den) });

function age(seconds: number, lang: Lang): string {
  if (seconds < 3_600)
    return lang === "en"
      ? `${Math.max(1, Math.round(seconds / 60))} min`
      : `${Math.max(1, Math.round(seconds / 60))}분`;
  if (seconds < 172_800)
    return lang === "en" ? `${Math.round(seconds / 3_600)} h` : `${Math.round(seconds / 3_600)}시간`;
  return lang === "en" ? `${Math.round(seconds / 86_400)} d` : `${Math.round(seconds / 86_400)}일`;
}

export function Positions({ f, lang, onDone }: { f: Facts; lang: Lang; onDone: () => void }) {
  const { card: liveCard } = useLive();
  const card = liveCard ?? f.card;
  const q = card.quoteDecimals;
  const sym = card.quoteSymbol;
  const ctx = { quoteDecimals: q, quoteSymbol: sym };
  const { state, run } = useSend(ctx, onDone);
  const [asking, setAsking] = useState<string | "all" | null>(null);
  const busy = state.kind === "working";
  const owner = getAddress(card.strip.roles.owner);
  const vault = getAddress(card.vault);
  const stopBps = f.mandate.stopLossBps;

  const exitFor = (symbol: string): Call | null => {
    const c = f.closes.find((x) => x.symbol === symbol);
    if (c === undefined || c.minOut === null) return null;
    return {
      to: vault,
      data: encodeFunctionData({
        abi: mandateVaultAbi,
        functionName: "ownerExit",
        args: [getAddress(c.asset), BigInt(c.qty), BigInt(c.minOut)],
      }),
    };
  };

  const confirmText = (symbols: readonly string[]): string =>
    symbols
      .map((s) => {
        const c = f.closes.find((x) => x.symbol === s);
        if (c === undefined || c.quoteOut === null || c.minOut === null) return `${s}: ${T.noQuote[lang]}`;
        const out = formatUnits(BigInt(c.quoteOut), q);
        const min = formatUnits(BigInt(c.minOut), q);
        const impact = c.impactBps === null ? "?" : (c.impactBps / 100).toFixed(2);
        return lang === "en"
          ? `${formatUnits(BigInt(c.qty), c.decimals, 4)} ${s} for about ${out} ${sym}, moving the pool ${impact}%; at least about ${min} ${sym}. The exact minimum is set from the chain when you confirm, never below the pool's average price.`
          : `${formatUnits(BigInt(c.qty), c.decimals, 4)} ${s}을(를) 약 ${out} ${sym}에, 풀 가격 ${impact}% 이동; 최소 약 ${min} ${sym}. 정확한 최소 금액은 확인할 때 체인에서 정하며, 풀의 평균 가격보다 낮지 않습니다.`;
      })
      .join(" ");

  /** Whether any of these sales moves the price more than the mandate lets the agent move it on a trade. */
  const heavy = (symbols: readonly string[]): boolean =>
    symbols.some((s) => {
      const c = f.closes.find((x) => x.symbol === s);
      return c !== undefined && c.impactBps !== null && c.impactBps > f.mandate.maxImpactBps;
    });

  async function onSell(symbols: readonly string[]) {
    const chosen = symbols.map((s) => f.closes.find((x) => x.symbol === s)).filter((x) => x !== undefined);
    if (chosen.length === 0) return;
    // the minimum each exit asks for is set now, from the chain at the latest block, never from the desk's reading
    await run(
      card.chainId,
      ownerOnly(owner),
      async (c) =>
        Promise.all(chosen.map((x) => exitAtClick(c.pub, card.chainId, vault, getAddress(x.asset), BigInt(x.qty)))),
      T.done,
    );
    setAsking(null);
  }

  const symbols = card.positions.map((p) => p.symbol);
  return (
    <section className="card desk-positions" aria-labelledby="positions-title">
      <div className="section-head">
        <h2 id="positions-title" className="controls-title">
          {T.title[lang]}
        </h2>
        <span className="dm-source">
          {readTag(card.mode, lang)} · block {Number(card.block).toLocaleString("en-US")}
        </span>
        {symbols.length > 1 ? (
          <button type="button" className="halt" onClick={() => setAsking("all")} disabled={busy}>
            {T.closeAll[lang]}
          </button>
        ) : null}
      </div>
      {card.positions.length === 0 ? (
        <p className="empty">{T.none[lang]}</p>
      ) : (
        <div
          className="table-wrap"
          // a table wider than a phone scrolls sideways; the keyboard must reach it too
          tabIndex={0}
          role="region"
          aria-label={T.table[lang]}
        >
          <table className="positions">
            <thead>
              <tr>
                <th>{T.asset[lang]}</th>
                <th className="r">{T.held[lang]}</th>
                <th className="r">{T.cost[lang]}</th>
                <th className="r">{T.pool[lang]}</th>
                <th className="r">{T.world[lang]}</th>
                <th className="r">{T.pnl[lang]}</th>
                <th className="r">{T.stop[lang]}</th>
                <th className="r">{T.age[lang]}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {card.positions.map((p) => {
                const qty = BigInt(p.qty);
                const cost = BigInt(p.cost);
                const pnl = BigInt(p.atPool.pnl);
                const pct = cost === 0n ? 0 : Number((pnl * 10_000n) / cost) / 100;
                const unit = (v: bigint) => (qty === 0n ? 0n : (v * 10n ** BigInt(p.assetDecimals)) / qty);
                const opened = f.positionsAge[p.symbol] ?? 0;
                return (
                  <tr key={p.asset}>
                    <th scope="row">{p.symbol}</th>
                    <td className="r dm-figure" data-label={T.held[lang]}>
                      <span className="cell">{formatUnits(qty, p.assetDecimals, 4)}</span>
                    </td>
                    <td className="r dm-figure" data-label={T.cost[lang]}>
                      <span className="cell">{formatUnits(unit(cost), q, 4)}</span>
                    </td>
                    <td className="r dm-figure" data-label={T.pool[lang]}>
                      <span className="cell">{formatPrice(price(p.poolPrice), p.assetDecimals, q)}</span>
                    </td>
                    <td className="r dm-figure" data-label={T.world[lang]}>
                      <span className="cell">
                        {p.worldPrice ? formatPrice(price(p.worldPrice), p.assetDecimals, q) : T.stale[lang]}
                      </span>
                    </td>
                    <td
                      className={`r dm-figure ${pnl > 0n ? "gain" : pnl < 0n ? "loss" : ""}`}
                      data-label={T.pnl[lang]}
                    >
                      <span className="cell">
                        {pnl > 0n ? "▲" : pnl < 0n ? "▼" : "◇"} {formatUnits(pnl < 0n ? -pnl : pnl, q)} (
                        {pct.toFixed(1)}
                        %)
                      </span>
                    </td>
                    <td className="r dm-figure" data-label={T.stop[lang]}>
                      <span className="cell">
                        {stopBps === 0
                          ? lang === "en"
                            ? "off"
                            : "꺼짐"
                          : formatUnits((unit(cost) * BigInt(10_000 - stopBps)) / 10_000n, q, 4)}
                      </span>
                    </td>
                    <td className="r dm-figure" data-label={T.age[lang]}>
                      <span className="cell">{opened === 0 ? "—" : age(card.blockTime - opened, lang)}</span>
                    </td>
                    <td className="r" data-label={""}>
                      <span className="cell">
                        <button type="button" onClick={() => setAsking(p.symbol)} disabled={busy}>
                          {T.close[lang]}
                        </button>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {asking === null ? null : (
        <div className="confirm" role="alertdialog" aria-label={T.confirm[lang]}>
          <span>{confirmText(asking === "all" ? symbols : [asking])}</span>
          {heavy(asking === "all" ? symbols : [asking]) ? (
            <span className="banner risk">
              {lang === "en"
                ? `! This moves the price more than the ${(f.mandate.maxImpactBps / 100).toFixed(2)}% your limits allow the agent on a trade. Selling in parts, or later, may bring more.`
                : `! 한도가 에이전트 거래에 허용하는 ${(f.mandate.maxImpactBps / 100).toFixed(2)}%보다 가격을 많이 움직입니다. 나눠서 또는 나중에 팔면 더 받을 수 있습니다.`}
            </span>
          ) : null}
          <button
            type="button"
            className="primary"
            onClick={() => void onSell(asking === "all" ? symbols : [asking])}
            disabled={busy || (asking === "all" ? symbols : [asking]).every((s) => exitFor(s) === null)}
          >
            {T.yes[lang]}
          </button>
          <button type="button" onClick={() => setAsking(null)} disabled={busy}>
            {T.no[lang]}
          </button>
        </div>
      )}
      <SendResult s={state} lang={lang} chainId={card.chainId} />
      {card.positions.length === 0 ? null : <p className="dm-source">{T.note[lang]}</p>}
    </section>
  );
}
