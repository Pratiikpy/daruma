"use client";
/**
 * The desk's six tiles (PRODUCT 4.4 item 1): equity, since start beside doing nothing, today, max drawdown, fees and
 * gas, decisions. Equity and today follow the live stream; the rest are the server's reading, each with its source and
 * the count behind it. A figure that cannot be given yet says why instead of showing zero.
 */
import { formatUnits } from "../../lib/card";
import { toUnits } from "../../lib/controls/proposal";
import type { Lang } from "../../lib/i18n";
import { useLive } from "../LiveProvider";
import { bi, dateUtc, pctBps, type Facts } from "./shared";
import { readTag } from "../../lib/mode";

const T = {
  equity: bi("Equity", "평가액"),
  since: bi("Since start", "시작 이후"),
  today: bi("Today", "오늘"),
  dd: bi("Max drawdown", "최대 하락폭"),
  costs: bi("Fees and gas", "수수료와 가스"),
  decisions: bi("Decisions", "결정"),
  computed: bi("computed", "계산"),
  record: bi("signed record", "서명 기록"),
  notYet: bi("not enough readings yet", "아직 읽은 값이 부족함"),
  unvalued: bi(
    "a deposit or withdrawal could not be valued, so no figure is shown",
    "입출금 중 가치를 알 수 없는 것이 있어 수치를 표시하지 않음",
  ),
};

/** A decimal string cut to 8 places, never rounded up. */
function trim8(s: string): string {
  const [w = "0", f = ""] = s.split(".");
  return f.length > 0 ? `${w}.${f.slice(0, 8)}` : w;
}

function Tile({ name, value, caption, tone }: { name: string; value: string; caption: string; tone?: string }) {
  return (
    <li className="tile">
      <span className="label">{name}</span>
      <span className={`dm-figure big ${tone ?? ""}`}>{value}</span>
      <span className="dm-source">{caption}</span>
    </li>
  );
}

export function Tiles({ f, lang }: { f: Facts; lang: Lang }) {
  const { card: liveCard } = useLive();
  const card = liveCard ?? f.card;
  const q = card.quoteDecimals;
  const sym = card.quoteSymbol;
  const equity = `${formatUnits(BigInt(card.equityAtPool), q)} ${sym}`;
  const p = f.perf;
  const missing = p.unvaluedFlows > 0 ? T.unvalued[lang] : T.notYet[lang];
  const since =
    p.returnBps === null
      ? { value: "—", caption: missing }
      : {
          value: `${p.returnBps > 0 ? "▲" : p.returnBps < 0 ? "▼" : "◇"} ${pctBps(Math.abs(p.returnBps))}`,
          caption:
            lang === "en"
              ? `beside 0.00% for doing nothing · since ${dateUtc(p.firstTime ?? f.createdAt)} · ${p.used} readings · ${T.computed.en}`
              : `아무것도 안 하면 0.00% · ${dateUtc(p.firstTime ?? f.createdAt)}부터 · ${p.used}회 측정 · ${T.computed.ko}`,
        };
  const today =
    card.today === null
      ? { value: "—", caption: card.todayNote?.[lang] ?? "" }
      : {
          value: `${BigInt(card.today) > 0n ? "▲" : BigInt(card.today) < 0n ? "▼" : "◇"} ${formatUnits(BigInt(card.today) < 0n ? -BigInt(card.today) : BigInt(card.today), q)} ${sym}`,
          caption:
            lang === "en"
              ? `at the vault's TWAP · ${card.meters[0]?.used ?? "0"} trades`
              : `시간가중 기준 · 거래 ${card.meters[0]?.used ?? "0"}회`,
        };
  const dd =
    p.maxDrawdownBps === null
      ? { value: "—", caption: missing }
      : {
          value: p.maxDrawdownBps === 0 ? "0.00%" : `▼ ${pctBps(p.maxDrawdownBps)}`,
          caption:
            (p.troughTime === null ? "" : `${dateUtc(p.troughTime)} · `) +
            (lang === "en" ? `from ${p.used} readings · ${T.computed.en}` : `${p.used}회 측정 기준 · ${T.computed.ko}`),
        };
  const c = f.costs;
  const gasHsk = formatUnits(BigInt(c.gasWei), 18, 4);
  // gas in the quote token: wei × HSK's world price, in integers (the price kept to 8 decimals)
  const mid = f.hskUsd === null ? null : toUnits(trim8(f.hskUsd.mid), 8);
  const gasQuote = mid === null ? null : (BigInt(c.gasWei) * mid * 10n ** BigInt(q)) / (10n ** 18n * 10n ** 8n);
  const fees = formatUnits(BigInt(c.tradingCost), q);
  const costValue = `${formatUnits(BigInt(c.tradingCost) + (gasQuote ?? 0n), q)} ${sym}`;
  // a little gas is still shown as what it is, not rounded to zero
  const gasUsd =
    gasQuote === null ? null : formatUnits(gasQuote, q, gasQuote < 10n ** BigInt(Math.max(0, q - 2)) ? 6 : 4);
  const costCaption =
    lang === "en"
      ? `${fees} trading cost over ${c.trades} trades · ${gasHsk} HSK gas over ${c.txs} txs${gasUsd === null ? " (HSK's world price not read, so gas is left out of the total)" : ` ≈ ${gasUsd} ${sym} at HSK's world price`}`
      : `거래 ${c.trades}회 비용 ${fees} · 가스 ${gasHsk} HSK, ${c.txs}건${gasUsd === null ? "(HSK 외부 가격이 없어 합계에서 제외)" : ` ≈ ${gasUsd} ${sym}`}`;
  const n = f.counts;
  const decisions =
    n === null
      ? { value: "—", caption: f.recordWhy === null ? "" : lang === "en" ? f.recordWhy : "서명 기록을 읽을 수 없음" }
      : {
          value: String(n.total),
          caption:
            lang === "en"
              ? `${n.traded} traded · ${n.held} held · ${n.refused} refused · ${n.skipped} skipped for bad data${n.other > 0 ? ` · ${n.other} on their way` : ""} · ${T.record.en}`
              : `거래 ${n.traded} · 보유 ${n.held} · 거부 ${n.refused} · 데이터 문제로 건너뜀 ${n.skipped}${n.other > 0 ? ` · 진행 중 ${n.other}` : ""} · ${T.record.ko}`,
        };
  return (
    <ul className="tiles desk-tiles" aria-label={lang === "en" ? "The desk in six figures" : "여섯 가지 수치"}>
      <Tile
        name={T.equity[lang]}
        value={equity}
        caption={`${readTag(card.mode, lang)} · block ${Number(card.block).toLocaleString("en-US")}`}
      />
      <Tile name={T.since[lang]} value={since.value} caption={since.caption} />
      <Tile name={T.today[lang]} value={today.value} caption={today.caption} />
      <Tile name={T.dd[lang]} value={dd.value} caption={dd.caption} />
      <Tile name={T.costs[lang]} value={costValue} caption={costCaption} />
      <Tile name={T.decisions[lang]} value={decisions.value} caption={decisions.caption} />
    </ul>
  );
}
