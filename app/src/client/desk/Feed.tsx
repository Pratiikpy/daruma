"use client";
/**
 * The decisions feed (PRODUCT 4.4 item 6): newest first, one card per cycle of the signed record that did anything,
 * refusals at the same size as trades. Each card: when, its verdict with a glyph and a word, the asset and side, one
 * line of why, the gate that refused, the transaction's state and link.
 */
import { GATES } from "../../lib/answer/record";
import { formatUnits } from "../../lib/card";
import { explorerTx } from "../../lib/chains";
import type { DeskVerdict } from "../../lib/desk/decisions";
import type { Lang } from "../../lib/i18n";
import { bi, type Facts } from "./shared";

const VERDICT: Readonly<Record<DeskVerdict, { glyph: string; word: { en: string; ko: string }; tone: string }>> = {
  traded: { glyph: "✓", word: bi("Traded", "거래함"), tone: "allow" },
  refused: { glyph: "✕", word: bi("Refused", "거부"), tone: "refuse" },
  held: { glyph: "◇", word: bi("Held", "보유"), tone: "muted" },
  skipped: { glyph: "○", word: bi("Skipped", "건너뜀"), tone: "muted" },
  sending: { glyph: "…", word: bi("Sending", "보내는 중"), tone: "risk" },
  failed: { glyph: "✕", word: bi("Failed", "실패"), tone: "refuse" },
};

const MAX_SHOWN = 30;

export function Feed({ f, lang, now, onRetry }: { f: Facts; lang: Lang; now: number; onRetry: () => void }) {
  const q = f.card.quoteDecimals;
  const sym = f.card.quoteSymbol;
  const symbolOf = (pool: string | null): string =>
    pool === null ? "" : (f.pools[pool.toLowerCase()]?.symbol ?? `${pool.slice(0, 6)}…${pool.slice(-4)}`);
  const decimalsOf = (pool: string | null): number =>
    pool === null ? 18 : (f.pools[pool.toLowerCase()]?.decimals ?? 18);
  const watching = Math.max(0, now - f.createdAt);
  return (
    <section className="card desk-feed" aria-labelledby="feed-title">
      <div className="section-head">
        <h2 id="feed-title" className="controls-title">
          {lang === "en" ? "Decisions" : "결정"}
        </h2>
        <span className="dm-source">
          {lang === "en" ? "newest first · refusals included · signed record" : "최신순 · 거부 포함 · 서명 기록"}
        </span>
      </div>
      {f.decisions === null && f.recordWhy !== null && /could not be read|did not verify/.test(f.recordWhy) ? (
        <p className="banner refuse" role="alert">
          {lang === "en"
            ? "Could not load decisions: the signed record could not be read or did not verify."
            : "결정을 불러오지 못했습니다: 서명 기록을 읽지 못했거나 검증되지 않았습니다."}{" "}
          <button type="button" onClick={onRetry}>
            {lang === "en" ? "Retry" : "다시 시도"}
          </button>
        </p>
      ) : f.decisions === null ? (
        <p className="empty">
          {lang === "en"
            ? `No decisions to show: ${f.recordWhy ?? "the record is not available"}.`
            : f.recordWhy?.includes("another vault")
              ? "보여 줄 결정이 없습니다: 여기서 제공하는 기록은 이 금고가 아닌 다른 금고의 기록입니다."
              : "보여 줄 결정이 없습니다: 서명 기록을 이 서버에서 읽을 수 없습니다."}
        </p>
      ) : f.decisions.length === 0 ? (
        <p className="empty">
          {lang === "en"
            ? `No decisions yet. The vault has existed for ${Math.round(watching / 3_600)} h; the agent has not ruled on anything.`
            : `아직 결정이 없습니다. 금고가 생긴 지 ${Math.round(watching / 3_600)}시간, 에이전트가 판단한 것이 없습니다.`}
        </p>
      ) : (
        <ol className="feed">
          {f.decisions.slice(0, MAX_SHOWN).map((d) => {
            const v = VERDICT[d.verdict];
            const side =
              d.buy === null ? "" : d.buy ? (lang === "en" ? "Buy" : "매수") : lang === "en" ? "Sell" : "매도";
            const gate = d.gate === null ? null : GATES[d.gate];
            const link = d.txHash === null ? null : explorerTx(f.card.chainId, d.txHash as `0x${string}`);
            return (
              <li key={d.entry} className={`decision ${v.tone}`}>
                <div className="decision-head">
                  <span className={`badge ${v.tone}`}>
                    <span aria-hidden="true">{v.glyph}</span> {v.word[lang]}
                  </span>
                  <strong>
                    {side} {symbolOf(d.pool)}
                    {d.amountIn === null
                      ? ""
                      : ` · ${formatUnits(BigInt(d.amountIn), d.buy === false ? decimalsOf(d.pool) : q, 4)} ${d.buy === false ? symbolOf(d.pool) : sym}`}
                  </strong>
                  <span className="dm-source">
                    {d.at.replace("T", " ").replace("Z", " UTC")} · {lang === "en" ? "record" : "기록"} #{d.entry}
                  </span>
                </div>
                <p>{d.why}</p>
                <p className="dm-source">
                  {gate === undefined || gate === null ? null : (
                    <>
                      {lang === "en" ? "gate" : "관문"} {d.gate}: {gate[lang]} ·{" "}
                    </>
                  )}
                  {d.verdict === "refused"
                    ? lang === "en"
                      ? "simulated · not sent"
                      : "시뮬레이션만 · 보내지 않음"
                    : null}
                  {d.txState === null ? null : `${d.txState}`}
                  {link === null || d.txHash === null ? null : (
                    <>
                      {" · "}
                      <a href={link} target="_blank" rel="noopener noreferrer">
                        {d.txHash.slice(0, 10)}… ↗
                      </a>
                    </>
                  )}
                </p>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
