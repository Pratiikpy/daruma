/**
 * What an owner's rule cost to carry out (PRD T9, MASTER-PLAN X6), from its fills: against the vault's reference price
 * in the block before each fill, and against the whole amount as one swap quoted in the block before the first, gas
 * included both ways. A port of `core/src/daruma_core/rules/cost.py`, held to the same figures by a shared fixture
 * (`test/fixture/plan-cost.json`); integer arithmetic in the quote token's base units with the vault's tick pricing.
 */
import { valueAtTick } from "../exits/floor";

const BPS = 10_000n;

export interface PlanFill {
  readonly block: number;
  readonly tx: string;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  /** The vault's reference tick for the pool in the block before the fill. */
  readonly refTick: number;
  /** The fill's gas, its data fee included, in quote units at its block. */
  readonly gasQuote: bigint;
}

export interface OneSwap {
  readonly block: number;
  readonly amountOut: bigint | null;
  readonly why: string;
}

export interface PlanCost {
  readonly buy: boolean;
  readonly fills: readonly PlanFill[];
  readonly spent: bigint;
  readonly received: bigint;
  readonly gasQuote: bigint;
  /** Quote units beyond the reference price, gas included; negative when the plan did better. */
  readonly vsReference: bigint;
  readonly vsReferenceBps: string;
  readonly oneSwap: OneSwap;
  /** Quote units the slices saved against one swap, gas included; null when the pool could not take it at once. */
  readonly vsOneSwap: bigint | null;
  readonly vsOneSwapBps: string | null;
}

const abs = (x: bigint): bigint => (x < 0n ? -x : x);

/** `part` in basis points of `whole`, to two decimals, half to even (Python's `Decimal.quantize`). */
export function bps(part: bigint, whole: bigint): string {
  if (whole === 0n) return "0.00";
  const num = part * BPS * 100n;
  const neg = num < 0n !== whole < 0n && num !== 0n;
  const n = abs(num);
  const d = abs(whole);
  let q = n / d;
  const r = n % d;
  if (r * 2n > d || (r * 2n === d && q % 2n === 1n)) q += 1n;
  const s = q.toString().padStart(3, "0");
  const text = `${s.slice(0, -2)}.${s.slice(-2)}`;
  return neg && q !== 0n ? `-${text}` : text;
}

/** HSK in wei as quote units at a WHSK/quote pool's price, rounded up as a cost (`arbitrage/run.py` `wei_in_quote`). */
export function weiInQuote(wei: bigint, sqrtPriceX96: bigint, whskIsToken0: boolean): bigint {
  const sq = sqrtPriceX96 * sqrtPriceX96;
  if (whskIsToken0) return -(-(wei * sq) >> 192n);
  const num = wei << 192n;
  return (num + sq - 1n) / sq;
}

export function planCost(buy: boolean, assetIsToken0: boolean, fills: readonly PlanFill[], one: OneSwap): PlanCost {
  const first = fills[0];
  if (first === undefined) throw new Error("a rule with no fills has no cost yet");
  const sum = (f: (x: PlanFill) => bigint): bigint => fills.reduce((a, x) => a + f(x), 0n);
  const spent = sum((x) => x.amountIn);
  const received = sum((x) => x.amountOut);
  const gas = sum((x) => x.gasQuote);
  const refValue = sum((x) => valueAtTick(assetIsToken0, x.refTick, buy ? x.amountOut : x.amountIn));
  const vsReference = buy ? spent - refValue + gas : refValue - received + gas;
  const notional = buy ? spent : refValue;
  let vsOneSwap: bigint | null = null;
  if (one.amountOut !== null) {
    const oneGas = gas / BigInt(fills.length);
    const extra = received - one.amountOut;
    const extraQuote = buy ? valueAtTick(assetIsToken0, first.refTick, abs(extra)) * (extra >= 0n ? 1n : -1n) : extra;
    vsOneSwap = extraQuote - (gas - oneGas);
  }
  return {
    buy,
    fills,
    spent,
    received,
    gasQuote: gas,
    vsReference,
    vsReferenceBps: bps(vsReference, notional),
    oneSwap: one,
    vsOneSwap,
    vsOneSwapBps: vsOneSwap === null ? null : bps(vsOneSwap, notional),
  };
}

// ------------------------------------------------------------------------------------------------ as the card says it

interface Bi {
  readonly en: string;
  readonly ko: string;
}
export interface CostRow {
  readonly key: string;
  readonly label: Bi;
  readonly value: Bi;
}
export interface Unit {
  readonly symbol: string;
  readonly decimals: number;
}

const units = (v: bigint, u: Unit): string => {
  const base = 10n ** BigInt(u.decimals);
  const whole = (v / base).toLocaleString("en-US");
  const frac = (v % base).toString().padStart(u.decimals, "0").replace(/0+$/, "");
  return `${frac.length === 0 ? whole : `${whole}.${frac}`} ${u.symbol}`.trim();
};

/** The cost in the card's words: plain figures, each with its unit, the sign said in words. */
export function costRows(c: PlanCost, quote: Unit, asset: Unit): CostRow[] {
  const [inU, outU] = c.buy ? [quote, asset] : [asset, quote];
  const vsRef =
    c.vsReference >= 0n
      ? {
          en: `${units(c.vsReference, quote)} more than the reference price (${c.vsReferenceBps} bp)`,
          ko: `기준 가격보다 ${units(c.vsReference, quote)} 더 듦 (${c.vsReferenceBps} bp)`,
        }
      : {
          en: `${units(-c.vsReference, quote)} better than the reference price (${c.vsReferenceBps} bp)`,
          ko: `기준 가격보다 ${units(-c.vsReference, quote)} 유리 (${c.vsReferenceBps} bp)`,
        };
  const vsOne =
    c.vsOneSwap === null
      ? {
          en: "The pool could not have taken the whole amount in one swap.",
          ko: "풀이 전체 금액을 한 번에 받을 수 없었습니다.",
        }
      : c.vsOneSwap >= 0n
        ? {
            en: `${units(c.vsOneSwap, quote)} saved against one swap (${c.vsOneSwapBps ?? ""} bp)`,
            ko: `한 번에 거래할 때보다 ${units(c.vsOneSwap, quote)} 절약 (${c.vsOneSwapBps ?? ""} bp)`,
          }
        : {
            en: `${units(-c.vsOneSwap, quote)} more than one swap would have cost (${c.vsOneSwapBps ?? ""} bp)`,
            ko: `한 번에 거래할 때보다 ${units(-c.vsOneSwap, quote)} 더 듦 (${c.vsOneSwapBps ?? ""} bp)`,
          };
  const n = c.fills.length;
  return [
    { key: "in", label: { en: "Paid", ko: "지불" }, value: { en: units(c.spent, inU), ko: units(c.spent, inU) } },
    {
      key: "out",
      label: { en: "Received", ko: "수령" },
      value: { en: units(c.received, outU), ko: units(c.received, outU) },
    },
    {
      key: "gas",
      label: { en: `Gas, ${n} ${n === 1 ? "fill" : "fills"}`, ko: `가스, ${n}회 체결` },
      value: { en: units(c.gasQuote, quote), ko: units(c.gasQuote, quote) },
    },
    { key: "ref", label: { en: "Against the reference", ko: "기준 가격 대비" }, value: vsRef },
    { key: "one", label: { en: "Against one swap", ko: "한 번 거래 대비" }, value: vsOne },
  ];
}
