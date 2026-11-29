"use client";
/**
 * The risk panel (PRODUCT 4.4 item 7, PRD P6): each limit's use as label, value, thin gauge and word (never colour
 * alone), then every protection in force with its reason and when it lifts.
 */
import { formatUnits } from "../../lib/card";
import type { Lang } from "../../lib/i18n";
import { bi, timeUtc, type Facts } from "./shared";

const WORD = {
  within: { glyph: "", text: bi("within the limit", "한도 안") },
  near: { glyph: "! ", text: bi("near the limit", "한도 근접") },
  at: { glyph: "✕ ", text: bi("at the limit", "한도 도달") },
} as const;

export function Risk({ f, lang }: { f: Facts; lang: Lang }) {
  const q = f.card.quoteDecimals;
  const sym = f.card.quoteSymbol;
  const show = (v: string, unit: string): string =>
    unit === "quote" ? `${formatUnits(BigInt(v), q)}` : unit === "bps" ? `${(Number(v) / 100).toFixed(2)}%` : v;
  return (
    <section className="card desk-risk" aria-labelledby="risk-title">
      <div className="section-head">
        <h2 id="risk-title" className="controls-title">
          {lang === "en" ? "Risk" : "위험"}
        </h2>
        <span className="dm-source">
          {lang === "en" ? "read at block" : "읽은 블록"} {Number(f.card.block).toLocaleString("en-US")}
        </span>
      </div>
      <ul className="gauges">
        {f.gauges.map((g) => {
          const used = BigInt(g.used);
          const limit = BigInt(g.limit);
          const share = limit > 0n ? Math.min(100, Number((used * 1000n) / limit) / 10) : used > 0n ? 100 : 0;
          const w = WORD[g.level];
          return (
            <li key={g.key} className={g.level}>
              <span className="label">{g.name[lang]}</span>
              <span className="dm-figure">
                {show(g.used, g.unit)} / {show(g.limit, g.unit)}
                {g.unit === "quote" ? ` ${sym}` : ""}
              </span>
              <span className="bar" aria-hidden="true">
                <i style={{ width: `${share}%` }} />
              </span>
              <span className="word">
                {w.glyph}
                {w.text[lang]}
              </span>
            </li>
          );
        })}
      </ul>
      {f.gauges.some((g) => g.key === "loss") ? null : (
        <p className="dm-source">
          {lang === "en"
            ? "The day's loss budget and the drawdown against the ladder appear once the vault has valued itself today (at its first trade or checkpoint)."
            : "하루 손실 한도와 사다리 대비 하락은 금고가 오늘 자기 가치를 계산한 뒤(첫 거래나 체크포인트) 나타납니다."}
        </p>
      )}
      <h3>{lang === "en" ? "Protections in force" : "적용 중인 보호"}</h3>
      {f.protections.length === 0 ? (
        <p className="empty">
          {lang === "en" ? "None: nothing is holding the agent back." : "없음: 에이전트를 막는 것이 없습니다."}
        </p>
      ) : (
        <ul className="protections">
          {f.protections.map((p) => (
            <li key={p.key}>
              <strong>{p.what[lang]}</strong>: {p.why[lang]}.{" "}
              <span className="dm-source">
                {p.until === null
                  ? lang === "en"
                    ? "Lifts only when the owner acts."
                    : "소유자가 조치해야 풀립니다."
                  : lang === "en"
                    ? `Lifts on its own at ${timeUtc(p.until)}.`
                    : `${timeUtc(p.until)}에 저절로 풀립니다.`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
