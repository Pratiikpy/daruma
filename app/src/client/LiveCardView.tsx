"use client";
/**
 * The pinned live card (PRD C1, C2), drawn with the brand kit: equity at both marks, today, open profit and loss at both
 * marks with the one-line reason they differ, each position, the mandate's meters, the block and its age. Every figure
 * carries its source tag; gain and loss carry a glyph and a word as well as a colour.
 */
import { useEffect, useState } from "react";
import { formatPrice, formatUnits, type LiveCard, type Price } from "../lib/card";
import { useLiveCard, type Wire } from "./useLiveCard";

const big = (s: string): bigint => BigInt(s);
const price = (p: Wire<Price>): Price => ({ num: big(p.num), den: big(p.den) });

function Signed({ value, decimals, symbol }: { value: string; decimals: number; symbol: string }) {
  const v = big(value);
  const cls = v > 0n ? "gain" : v < 0n ? "loss" : "flat";
  const glyph = v > 0n ? "▲" : v < 0n ? "▼" : "◇";
  const word = v > 0n ? "up" : v < 0n ? "down" : "flat";
  return (
    <span className={`dm-figure signed ${cls}`}>
      <span aria-hidden="true">{glyph}</span> {formatUnits(v < 0n ? -v : v, decimals)} {symbol}{" "}
      <span className="word">{word}</span>
    </span>
  );
}

/** Seconds now, starting from the server's clock so the first render matches the server's HTML exactly. */
function useNow(serverNow: number): number {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function LiveCardView({
  initial,
  seq,
  epoch,
  serverNow,
}: {
  initial: Wire<LiveCard> | null;
  seq: number;
  epoch: string;
  serverNow: number;
}) {
  const { card, status, error } = useLiveCard(initial, seq, epoch);
  const now = useNow(serverNow);
  if (!card) {
    return (
      <section className="card live-card" aria-busy="true" aria-label="Live card">
        <p className="dm-source">Reading the vault from HSK Chain…</p>
      </section>
    );
  }
  const q = card.quoteDecimals;
  const sym = card.quoteSymbol;
  const age = Math.max(0, now - card.blockTime);
  return (
    <section className="card live-card" aria-label="Live card" aria-live="polite">
      <header className="live-head">
        <span className={`stream ${status}`}>
          {status === "live" ? "live" : status === "reconnecting" ? "reconnecting" : "connecting"}
        </span>
        <span className="dm-source">
          chain {card.chainId} · block {Number(card.block).toLocaleString("en-US")} · {age} s ago
        </span>
        {error ? <span className="dm-source stale">last read failed: {error}</span> : null}
      </header>
      <div className="equity">
        <div>
          <span className="label">Equity at the pool's price</span>
          <span className="dm-figure big">
            {formatUnits(big(card.equityAtPool), q)} {sym}
          </span>
        </div>
        <div>
          <span className="label">At the world price</span>
          <span className="dm-figure big">
            {card.equityAtWorld === null ? "not fresh" : `${formatUnits(big(card.equityAtWorld), q)} ${sym}`}
          </span>
        </div>
        <div>
          <span className="label">Today</span>
          {card.today === null ? (
            <span className="note">{card.todayNote}</span>
          ) : (
            <>
              <Signed value={card.today} decimals={q} symbol={sym} />
              <span className="dm-source">at the vault's TWAP valuation</span>
            </>
          )}
        </div>
      </div>
      {card.marksLine === null ? null : <p className="marks">{card.marksLine}</p>}
      {card.positions.length === 0 ? (
        <p className="empty">
          No open positions. Cash {formatUnits(big(card.cash), q)} {sym}.
        </p>
      ) : (
        <table className="positions">
          <thead>
            <tr>
              <th>Asset</th>
              <th className="r">Held</th>
              <th className="r">Paid</th>
              <th className="r">Pool price</th>
              <th className="r">World price</th>
              <th className="r">Open at pool</th>
              <th className="r">Open at world</th>
            </tr>
          </thead>
          <tbody>
            {card.positions.map((p) => (
              <tr key={p.asset}>
                <td>{p.symbol}</td>
                <td className="r dm-figure">{formatUnits(big(p.qty), p.assetDecimals, 4)}</td>
                <td className="r dm-figure">{formatUnits(big(p.cost), q)}</td>
                <td className="r dm-figure">{formatPrice(price(p.poolPrice), p.assetDecimals, q)}</td>
                <td className="r dm-figure">
                  {p.worldPrice ? formatPrice(price(p.worldPrice), p.assetDecimals, q) : "stale"}
                </td>
                <td className="r">
                  <Signed value={p.atPool.pnl} decimals={q} symbol={sym} />
                </td>
                <td className="r">{p.atWorld ? <Signed value={p.atWorld.pnl} decimals={q} symbol={sym} /> : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ul className="meters" aria-label="Today against the mandate">
        {card.meters.map((m) => {
          const used = big(m.used);
          const limit = big(m.limit);
          const share = limit > 0n ? Number((used * 1000n) / limit) / 10 : 0;
          const count = m.label === "trades today";
          return (
            <li key={m.label}>
              <span className="label">{m.label}</span>
              <span className="dm-figure">
                {count ? `${used} of ${limit}` : `${formatUnits(used, q)} of ${formatUnits(limit, q)} ${sym}`}
              </span>
              <span className={`bar ${share >= 80 ? "near" : ""}`} aria-hidden="true">
                <i style={{ width: `${Math.min(100, share)}%` }} />
              </span>
            </li>
          );
        })}
      </ul>
      <footer className="dm-source">
        {card.state === "trading"
          ? "trading inside its limits"
          : card.state === "limits expired"
            ? "not trading: your limits have expired; renew them to trade again"
            : card.state}
        {card.ladderStep > 0 ? ` · loss ladder at step ${card.ladderStep}` : ""} · read from the vault{" "}
        {card.vault.slice(0, 6)}…{card.vault.slice(-4)}
      </footer>
    </section>
  );
}
