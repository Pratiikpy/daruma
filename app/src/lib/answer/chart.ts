/**
 * Charts in the conversation, drawn by the app from readings at past blocks (PRD C7, F45). QuantDinger's rule
 * (`harvest/QuantDinger.md` 3.15): whatever a writer says, the chart the user sees is rebuilt by the server from real
 * data. Here no writer touches it at all: the series are the chain's values at each block, and the one line beside the
 * chart is written through `Figures`, so the number checker grounds it like any other.
 */
import { formatPrice, formatUnits, type Price } from "../card";
import type { Bilingual } from "../controls/proposal";
import type { Figures } from "./figures";

export interface ChartPoint {
  readonly time: number;
  readonly block: string;
  readonly value: number;
}

export interface ChartSeries {
  readonly name: Bilingual;
  readonly points: readonly ChartPoint[];
}

export interface Chart {
  readonly kind: "line";
  readonly title: Bilingual;
  /** What the y axis counts, for its label and the table. */
  readonly unit: string;
  /** Decimal places a value is shown with. */
  readonly places: number;
  readonly series: readonly ChartSeries[];
}

/** One reading as the chart needs it (`server/history.ts`). */
export interface ChartReading {
  readonly block: bigint;
  readonly time: number;
  readonly equity: bigint;
  readonly pools: readonly {
    readonly symbol: string;
    readonly assetDecimals: number;
    readonly pool: Price;
    readonly world: Price | null;
  }[];
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
// four places, as the answer beside the chart writes a price
const PRICE_PLACES = 4;

export type ChartAsk = "equity" | "price";

export function chartAsk(text: string): ChartAsk {
  return /\b(price|prices|spread|whsk|wbtc|weth)\b|가격|시세|스프레드/i.test(text) ? "price" : "equity";
}

export interface Built {
  readonly chart: Chart | null;
  readonly line: Bilingual;
}

export function buildChart(
  ask: ChartAsk,
  readings: readonly ChartReading[],
  quoteDecimals: number,
  quoteSymbol: string,
  f: Figures,
): Built {
  if (readings.length < 2) {
    return {
      chart: null,
      line: bi(
        "There are not enough readings of the last day to draw a chart: the vault is newer than that, or the chain did not answer.",
        "지난 하루의 기록이 부족해 차트를 그릴 수 없습니다. 금고가 그보다 새롭거나 체인이 응답하지 않았습니다.",
      ),
    };
  }
  const first = readings[0];
  const last = readings[readings.length - 1];
  if (first === undefined || last === undefined) return { chart: null, line: bi("No readings.", "기록이 없습니다.") };
  const n = f.count(readings.length);
  if (ask === "equity") {
    const points = readings.map((r) => ({
      time: r.time,
      block: r.block.toString(),
      value: Number(formatUnits(r.equity, quoteDecimals, 2).replace(/,/g, "")),
    }));
    const values = readings.map((r) => r.equity);
    const lo = values.reduce((a, b) => (b < a ? b : a));
    const hi = values.reduce((a, b) => (b > a ? b : a));
    const from = f.units(first.equity, quoteDecimals);
    const to = f.units(last.equity, quoteDecimals);
    const low = f.units(lo, quoteDecimals);
    const high = f.units(hi, quoteDecimals);
    return {
      chart: {
        kind: "line",
        title: bi(`Equity at the pool's price, ${quoteSymbol}`, `풀 가격 기준 평가액, ${quoteSymbol}`),
        unit: quoteSymbol,
        places: 2,
        series: [{ name: bi("Equity", "평가액"), points }],
      },
      line: bi(
        `Over the last day, ${n} readings: from ${from} to ${to} ${quoteSymbol}, low ${low}, high ${high}.`,
        `지난 하루 ${n}회 기록: ${from}에서 ${to} ${quoteSymbol}, 최저 ${low}, 최고 ${high}.`,
      ),
    };
  }
  // the first listed pool's price against the world price the vault reads
  const p0 = last.pools[0];
  if (p0 === undefined)
    return { chart: null, line: bi("This vault lists no pool yet.", "이 금고에는 아직 풀이 없습니다.") };
  const at = (p: Price) => Number(formatPrice(p, p0.assetDecimals, quoteDecimals, PRICE_PLACES).replace(/,/g, ""));
  const pool = readings.map((r) => ({
    time: r.time,
    block: r.block.toString(),
    value: at(r.pools[0]?.pool ?? p0.pool),
  }));
  const world = readings
    .filter((r) => r.pools[0]?.world != null)
    .map((r) => ({ time: r.time, block: r.block.toString(), value: at(r.pools[0]?.world as Price) }));
  const fromP = f.price(first.pools[0]?.pool ?? p0.pool, p0.assetDecimals, quoteDecimals);
  const toP = f.price(p0.pool, p0.assetDecimals, quoteDecimals);
  const worldNow = p0.world === null ? null : f.price(p0.world, p0.assetDecimals, quoteDecimals);
  return {
    chart: {
      kind: "line",
      title: bi(
        `${p0.symbol} in ${quoteSymbol}: the pool and the world price`,
        `${p0.symbol} 가격(${quoteSymbol}): 풀과 외부 가격`,
      ),
      unit: quoteSymbol,
      places: PRICE_PLACES,
      series: [
        { name: bi("HSKSwap pool", "HSKSwap 풀"), points: pool },
        ...(world.length >= 2 ? [{ name: bi("World price", "외부 가격"), points: world }] : []),
      ],
    },
    line:
      worldNow === null
        ? bi(
            `Over the last day, ${n} readings: the pool went from ${fromP} to ${toP} ${quoteSymbol}; the world price on chain is stale now.`,
            `지난 하루 ${n}회 기록: 풀 가격 ${fromP}에서 ${toP} ${quoteSymbol}. 지금 체인의 외부 가격은 오래되었습니다.`,
          )
        : bi(
            `Over the last day, ${n} readings: the pool went from ${fromP} to ${toP} ${quoteSymbol}; the world price is ${worldNow} now.`,
            `지난 하루 ${n}회 기록: 풀 가격 ${fromP}에서 ${toP} ${quoteSymbol}. 지금 외부 가격은 ${worldNow}입니다.`,
          ),
  };
}
