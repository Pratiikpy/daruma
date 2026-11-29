"use client";
/**
 * The committed limits (PRODUCT 4.6, 5.4): the line they collapse to, the rules a person checks first as tiles, every
 * one of the 22 in full, the expiry with its countdown, and the proof that the vault holds exactly these: its own
 * `mandateHash()` beside the hash computed here from the fields read, with the transaction that applied the version.
 */
import { explorerTx } from "../../lib/chains";
import { LABEL, show, type Display } from "../../lib/controls/fields";
import { FIELDS, type Field, type Mandate } from "../../lib/controls/mandate";
import type { Lang } from "../../lib/i18n";
import { bi, hex, short, until, utc, type Facts } from "./shared";

const TILES: readonly Field[] = [
  "maxTradeQuote",
  "maxTradesPerDay",
  "maxAssetBps",
  "dailyLossBps",
  "stopLossBps",
  "maxImpactBps",
];

const T = {
  title: bi("Your limits", "나의 한도"),
  active: bi("active", "적용 중"),
  aTrade: bi("a trade", "거래당"),
  aDay: bi("trades a day", "하루 거래"),
  expires: bi("expires", "만료"),
  expired: bi("expired", "만료됨"),
  assets: bi("Assets", "자산"),
  buying: bi("buying and selling", "매수와 매도"),
  sellOnly: bi("selling only", "매도만"),
  off: bi("not traded", "거래 안 함"),
  validUntil: bi("Valid until", "유효 기한"),
  all: bi("All 22 rules", "규칙 22개 전체"),
  matches: bi("The vault holds exactly these limits.", "금고에 정확히 이 한도가 있습니다."),
  differs: bi(
    "The vault's hash differs from these limits. Do not rely on this screen; read the vault on the explorer.",
    "금고의 해시가 이 한도와 다릅니다. 이 화면을 믿지 말고 탐색기에서 금고를 확인하세요.",
  ),
  hashHere: bi("hash of the rules shown", "보이는 규칙의 해시"),
  hashVault: bi("the vault's mandateHash()", "금고의 mandateHash()"),
  appliedIn: bi("applied in", "적용 거래"),
};

export function MandateCard({ f, m, lang, now }: { f: Facts; m: Mandate; lang: Lang; now: number }) {
  const d: Display = { decimals: f.quoteDecimals, symbol: f.quoteSymbol };
  const expired = Number(m.expiry) <= now;
  const same = f.vaultHash === f.localHash;
  const link = f.appliedTx === null ? null : explorerTx(f.chainId, hex(f.appliedTx));
  const line = [
    `${lang === "en" ? "Limits" : "한도"} #${m.version} ${T.active[lang]}`,
    lang === "en"
      ? `up to ${show("maxTradeQuote", m.maxTradeQuote, d, lang)} ${T.aTrade.en}`
      : `${T.aTrade.ko} 최대 ${show("maxTradeQuote", m.maxTradeQuote, d, lang)}`,
    lang === "en" ? `${m.maxTradesPerDay} ${T.aDay.en}` : `${T.aDay.ko} ${m.maxTradesPerDay}회`,
    `${expired ? T.expired[lang] : T.expires[lang]} ${show("expiry", m.expiry, d, lang)}`,
  ].join(" · ");
  return (
    <section className="card mandate-card" aria-labelledby="mandate-title">
      <h2 id="mandate-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p className="collapsed dm-figure">{line}</p>
      <ul className="tiles">
        {TILES.map((k) => (
          <li key={k}>
            <span className="label">{LABEL[k][lang]}</span>
            <span className="dm-figure">{show(k, m[k], d, lang)}</span>
          </li>
        ))}
        <li>
          <span className="label">{T.validUntil[lang]}</span>
          <span className={`dm-figure ${expired ? "refuse" : ""}`}>
            {utc(Number(m.expiry))} · {expired ? T.expired[lang] : until(Number(m.expiry), now, lang)}
          </span>
        </li>
        <li>
          <span className="label">{T.assets[lang]}</span>
          <span className="dm-figure">
            {f.assets.length === 0
              ? "—"
              : f.assets
                  .map((a) => `${a.symbol} (${(!a.enabled ? T.off : a.sellOnly ? T.sellOnly : T.buying)[lang]})`)
                  .join(", ")}
          </span>
        </li>
      </ul>
      <details className="all-rules">
        <summary>{T.all[lang]}</summary>
        <table>
          <tbody>
            {FIELDS.map((k) => (
              <tr key={k}>
                <th scope="row">{LABEL[k][lang]}</th>
                <td className="dm-figure r">{show(k, m[k], d, lang)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <div className={`hash-row ${same ? "allow" : "refuse"}`} role="status">
        <span aria-hidden="true">{same ? "✓" : "✕"}</span>
        <div>
          <p>{(same ? T.matches : T.differs)[lang]}</p>
          <p className="dm-source">
            {T.hashVault[lang]} <span title={f.vaultHash}>{short(f.vaultHash)}</span> · {T.hashHere[lang]}{" "}
            <span title={f.localHash}>{short(f.localHash)}</span>
            {link === null || f.appliedTx === null ? null : (
              <>
                {" "}
                · {T.appliedIn[lang]}{" "}
                <a href={link} target="_blank" rel="noopener noreferrer">
                  {short(f.appliedTx)} ↗
                </a>
              </>
            )}
          </p>
        </div>
      </div>
    </section>
  );
}
