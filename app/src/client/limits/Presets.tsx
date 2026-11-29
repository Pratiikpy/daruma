"use client";
/**
 * The three presets (PRODUCT 4.6, 14 q6), each with its numbers shown, not hidden behind a name, and the basis of the
 * trade size: a share of the vault's value now, or what the pool's depth takes for its price-impact ceiling.
 */
import { formatUnits } from "../../lib/card";
import { show, type Display } from "../../lib/controls/fields";
import type { Field } from "../../lib/controls/mandate";
import type { Lang } from "../../lib/i18n";
import { bi, type Facts } from "./shared";

const ROWS: readonly { field: Field; name: { en: string; ko: string } }[] = [
  { field: "maxTradeQuote", name: bi("a trade", "거래당") },
  { field: "maxTradesPerDay", name: bi("trades a day", "하루 거래") },
  { field: "dailyNotionalQuote", name: bi("a day in total", "하루 총액") },
  { field: "maxAssetBps", name: bi("most in one asset", "한 자산 최대") },
  { field: "minCashBps", name: bi("kept in cash", "현금 유지") },
  { field: "dailyLossBps", name: bi("stop for the day after losing", "하루 손실 한도") },
  { field: "stopLossBps", name: bi("stop loss", "손절") },
  { field: "maxImpactBps", name: bi("largest price impact", "최대 가격 영향") },
  { field: "cooldown", name: bi("between trades", "거래 간격") },
  { field: "twapWindow", name: bi("average price over", "평균 가격 구간") },
];

const T = {
  title: bi("Start from a preset", "프리셋으로 시작"),
  use: bi("Use these numbers", "이 숫자 쓰기"),
  note: bi(
    "Using a preset only fills the form below. Nothing changes until you approve it with your wallet.",
    "프리셋은 아래 양식만 채웁니다. 지갑으로 승인하기 전에는 아무것도 바뀌지 않습니다.",
  ),
  noSize: bi(
    "No trade size: neither the vault's value nor the pool could be read just now.",
    "거래 크기 없음: 지금 금고 가치와 풀을 읽지 못했습니다.",
  ),
};

export function Presets({ f, lang, onUse }: { f: Facts; lang: Lang; onUse: (i: number) => void }) {
  const d: Display = { decimals: f.quoteDecimals, symbol: f.quoteSymbol };
  return (
    <section className="presets" aria-labelledby="presets-title">
      <h3 id="presets-title">{T.title[lang]}</h3>
      <p className="dm-source">{T.note[lang]}</p>
      <div className="preset-row">
        {f.presets.map((p, i) => {
          const m = p.mandate;
          const value = (k: Field): string => {
            const raw = m[k as keyof typeof m];
            const v = typeof raw === "string" ? BigInt(raw) : (raw as number | boolean);
            return show(k, v as never, d, lang);
          };
          const b = p.tradeBasis;
          const basis =
            b.kind === "share"
              ? bi(
                  `${b.bps / 100}% of the vault's ${formatUnits(BigInt(b.of), f.quoteDecimals)} ${f.quoteSymbol} now`,
                  `현재 금고 ${formatUnits(BigInt(b.of), f.quoteDecimals)} ${f.quoteSymbol}의 ${b.bps / 100}%`,
                )
              : b.kind === "depth"
                ? bi(
                    `what moves the ${b.symbol} pool's price ${(b.bps / 100).toFixed(2)}% at its depth now`,
                    `지금 깊이에서 ${b.symbol} 풀 가격을 ${(b.bps / 100).toFixed(2)}% 움직이는 금액`,
                  )
                : T.noSize;
          return (
            <article key={p.key} className="preset">
              <h4>{p.name[lang]}</h4>
              <p className="blurb">{p.blurb[lang]}</p>
              <dl>
                {ROWS.map((r) => (
                  <div key={r.field}>
                    <dt>{r.name[lang]}</dt>
                    <dd className="dm-figure">{value(r.field)}</dd>
                  </div>
                ))}
              </dl>
              <p className="dm-source basis">
                {lang === "en" ? "Trade size: " : "거래 크기: "}
                {basis[lang]}
                {p.twapCappedFrom === null
                  ? ""
                  : lang === "en"
                    ? ` · average window shortened from ${p.twapCappedFrom / 60} min to what the pools' history covers`
                    : ` · 평균 구간을 ${p.twapCappedFrom / 60}분에서 풀 기록이 허용하는 만큼으로 줄임`}
              </p>
              <button type="button" onClick={() => onUse(i)} disabled={p.noSize}>
                {T.use[lang]}
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}
