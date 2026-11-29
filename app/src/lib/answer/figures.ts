/**
 * Figures written into a reply, each recorded with the exact value it shows (PRD C4): a builder never writes a number
 * except through here, so the number checker can ground every one of them in the turn's readings.
 */
import { formatPrice, formatUnits, type Price } from "../card";
import { fmtBps } from "../controls/proposal";
import type { Known, Unit } from "./numbers";

export class Figures {
  readonly known: Known[] = [];

  private add(value: number, unit: Unit): void {
    this.known.push({ value, unit });
    if (value < 0) this.known.push({ value: -value, unit }); // a direction is written as a glyph beside a size
  }

  /** An amount of a token, from base units. */
  units(v: bigint, decimals: number, shown = 2, unit: Unit = "quote"): string {
    const s = formatUnits(v, decimals, shown);
    this.add(Number(s.replace(/,/g, "").replace("−", "-")), unit);
    return s;
  }

  price(p: Price, assetDecimals: number, quoteDecimals: number): string {
    const s = formatPrice(p, assetDecimals, quoteDecimals, 4);
    this.add(Number(s.replace(/,/g, "")), "price");
    return s;
  }

  pct(bps: number | bigint): string {
    const s = fmtBps(Number(bps));
    this.add(Number(s.replace("%", "")), "percent");
    return s;
  }

  count(n: number | bigint): string {
    this.add(Number(n), "count");
    return n.toLocaleString("en-US");
  }

  /** A value already formatted (a mandate field, a quotation from the record), recorded as the figures it holds. */
  field(text: string, unit: Unit): string {
    for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)/g)) this.add(Number((m[1] ?? "").replace(/,/g, "")), unit);
    for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?%/g))
      this.add(Number((m[1] ?? "").replace(/,/g, "")), "percent");
    return text;
  }
}
