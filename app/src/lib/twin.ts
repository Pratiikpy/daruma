/**
 * Did the limits earn their keep (PRD V6; PRODUCT 4.7 item 4): the governed and the ungoverned twin and the random band
 * as the core wrote them (`python -m daruma_core.analysis twin` → `evidence/view/twin.json`), in words.
 *
 * The headline is the registered setting with the most signals, the one with the most evidence; every setting is in
 * the table beside it, so nothing is chosen to flatter. The record's size is said with every figure.
 */
import { GATES } from "./answer/record";
import type { Bilingual, Lang } from "./i18n";

export interface TwinRow {
  readonly hypothesis: string;
  readonly thresholdBps: number;
  readonly holdS: number;
  readonly signals: number;
  readonly ungoverned: { readonly trades: number; readonly profit: string };
  readonly governed: {
    readonly trades: number;
    readonly profit: string;
    readonly narrowed: number;
    readonly refusedBy: Readonly<Record<string, number>>;
  };
  readonly preventedLoss: string;
  readonly forgoneGain: string;
  readonly band: readonly [string, string, string] | null;
}

export interface TwinView {
  readonly chainId: number;
  readonly frames: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly hours: number;
  readonly dataSha256: string;
  readonly seeds: number;
  readonly generatedMs: number;
  readonly rows: readonly TwinRow[];
}

const ASSET: Readonly<Record<string, string>> = {
  "below-world-hsk": "WHSK",
  "below-world-eth": "WETH",
  "below-world-btc": "WBTC",
};

export const assetOf = (h: string): string => ASSET[h] ?? h;

/** The setting with the most signals, ties to the first in the registered order; null when no setting fired. */
export function headline(v: TwinView): TwinRow | null {
  let best: TwinRow | null = null;
  for (const r of v.rows) if (r.signals > 0 && (best === null || r.signals > best.signals)) best = r;
  return best;
}

const usdt = (s: string): string => {
  const n = Number(s);
  return `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(2)} USDT`;
};
const hold = (s: number, lang: Lang): string =>
  s % 3_600 === 0
    ? lang === "en"
      ? `${s / 3_600} h`
      : `${s / 3_600}시간`
    : lang === "en"
      ? `${s / 60} min`
      : `${s / 60}분`;

/** The record the twin ran on, in one line. */
export function recordLine(v: TwinView, lang: Lang): string {
  const span = v.hours.toFixed(1);
  return lang === "en"
    ? `On ${v.frames} recorded one-minute frames of mainnet HSKSwap, spread over ${span} hours (the recorder did not run throughout).`
    : `메인넷 HSKSwap을 1분마다 기록한 ${v.frames}개 프레임, ${span}시간에 걸친 기록입니다(기록기가 내내 돌지는 않았습니다).`;
}

/** The refusals by gate, named. */
export function refusedLine(r: TwinRow, lang: Lang): string {
  const parts = Object.entries(r.governed.refusedBy)
    .sort((a, b) => b[1] - a[1])
    .map(([g, n]) => {
      const name =
        g === "none" ? (lang === "en" ? "no gate named" : "이름 없는 관문") : (GATES[Number(g)]?.[lang] ?? `gate ${g}`);
      return lang === "en" ? `${n} by the ${name} gate` : `${name} 관문에서 ${n}건`;
    });
  if (parts.length === 0) return lang === "en" ? "none refused" : "거절 없음";
  return lang === "en" ? `refused ${parts.join(", ")}` : `거절: ${parts.join(", ")}`;
}

/** A band whose 5th and 95th percentiles round to the same cent. */
const narrow = (b: readonly [string, string, string]): boolean => Math.abs(Number(b[2]) - Number(b[0])) < 0.005;

/** The band in a table cell: one figure when it is that narrow. */
export function bandText(b: readonly [string, string, string]): string {
  return narrow(b) ? `≈ ${usdt(b[1])}` : `${usdt(b[0])} … ${usdt(b[2])}`;
}

/** The headline in plain words: the rule, what it did unchecked, through the limits, and by chance. */
export function headlineLines(r: TwinRow, lang: Lang): readonly string[] {
  const asset = assetOf(r.hypothesis);
  const rule =
    lang === "en"
      ? `The registered rule "buy ${asset} when HSKSwap is at least ${r.thresholdBps} bp below the world, hold ${hold(r.holdS, lang)}"`
      : `등록된 규칙 "HSKSwap이 시장보다 ${r.thresholdBps}bp 이상 쌀 때 ${asset}를 사서 ${hold(r.holdS, lang)} 보유"`;
  const lines = [
    lang === "en"
      ? `${rule} fired ${r.signals} times. Taken unchecked at 20 USDT each, it made ${usdt(r.ungoverned.profit)}.`
      : `${rule}은(는) ${r.signals}번 신호를 냈습니다. 매번 20 USDT로 제한 없이 거래하면 ${usdt(r.ungoverned.profit)}였습니다.`,
    lang === "en"
      ? `Through Daruma's limits it traded ${r.governed.trades} times${r.governed.narrowed > 0 ? `, ${r.governed.narrowed} of them smaller` : ""}, and made ${usdt(r.governed.profit)}; ${refusedLine(r, lang)}.`
      : `다루마의 한도를 거치면 ${r.governed.trades}번 거래했고${r.governed.narrowed > 0 ? ` (그중 ${r.governed.narrowed}번은 더 작게)` : ""} ${usdt(r.governed.profit)}였습니다. ${refusedLine(r, lang)}.`,
  ];
  if (r.band !== null)
    lines.push(
      narrow(r.band)
        ? lang === "en"
          ? `The same number of entries at random frames came to about ${usdt(r.band[1])} whichever frames they took: the gap was there almost all the time, so timing changed little.`
          : `같은 수의 진입을 무작위 시점에 하면 어느 시점이든 약 ${usdt(r.band[1])}였습니다. 가격 차이가 거의 늘 있어 시점은 별 차이를 만들지 않았습니다.`
        : lang === "en"
          ? `The same number of entries at random frames made between ${usdt(r.band[0])} and ${usdt(r.band[2])} (5th to 95th percentile).`
          : `같은 수의 진입을 무작위 시점에 하면 ${usdt(r.band[0])}에서 ${usdt(r.band[2])} 사이였습니다(5~95백분위).`,
    );
  lines.push(
    lang === "en"
      ? `The limits prevented ${usdt(r.preventedLoss)} of loss and gave up ${usdt(r.forgoneGain)} of gain.`
      : `한도가 막은 손실은 ${usdt(r.preventedLoss)}, 놓친 이익은 ${usdt(r.forgoneGain)}입니다.`,
  );
  return lines;
}

/** What the record cannot say, said whenever it is short. */
export function caveat(v: TwinView, lang: Lang): string {
  return lang === "en"
    ? `${v.frames} minutes is far too short to call anything an edge or a loss for good. What it does show: a gap below the world that does not close is not an edge, and the limits cannot know that in advance; they make the mistake smaller and rarer.`
    : `${v.frames}분은 무엇을 확실한 수익이나 손실이라 부르기엔 너무 짧습니다. 다만 보여 주는 것은 있습니다: 닫히지 않는 가격 차이는 수익 기회가 아니며, 한도는 그것을 미리 알 수 없고 실수를 더 작고 드물게 만들 뿐입니다.`;
}

export { hold as holdText, usdt as usdtText };
export type { Bilingual };
