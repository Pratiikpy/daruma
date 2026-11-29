/**
 * The live card (PRD C1, C2): what the vault holds and what it is worth, read from the chain at one block, with profit
 * and loss marked two ways, at the pool's own price and at the world price, both labelled, and the gap between them said
 * in one line. Every figure here is a pure function of the chain's values at that block, so it can be recomputed.
 *
 * Prices are quote-token units per whole asset, as exact rationals from a tick (`1.0001 ^ tick`, Uniswap v3's price).
 * Amounts are base units (bigint) until they are shown.
 */
import type { Bilingual } from "./i18n";
import type { Mode } from "./mode";

export interface PositionFacts {
  readonly asset: string;
  readonly symbol: string;
  readonly assetDecimals: number;
  readonly assetIsToken0: boolean;
  readonly pool: string;
  /** Held quantity, base units. */
  readonly qty: bigint;
  /** What the vault booked as paid for it, quote base units (`MandateVault.positions`). */
  readonly cost: bigint;
  /** The pool's current tick (`slot0`). */
  readonly poolTick: number;
  /** The world reference's tick on chain (`ReferenceFeed.read`), and whether it is fresh. */
  readonly worldTick: number;
  readonly worldFresh: boolean;
}

export interface MandateFacts {
  readonly maxTradesPerDay: number;
  readonly dailyNotionalQuote: bigint;
  readonly dailyCostQuote: bigint;
  readonly dailyLossBps: number;
  readonly expiry: number;
  /** For the strip's limits line. */
  readonly maxTradeQuote: bigint;
  readonly stopLossBps: number;
  /** Seconds without a heartbeat after which anyone may close the positions (V11); the header turns red past it. */
  readonly heartbeatTimeout: number;
}

/** Who may act on the vault, and the agent's key: for the strip's controls and its banners. */
export interface RolesFacts {
  readonly owner: string;
  readonly guardian: string | null;
  readonly agent: string;
  readonly agentExpiry: number;
  /** The agent key's native balance, for gas, in wei. */
  readonly agentGas: bigint;
  /** Why entries are paused, as the vault records it (bytes32 text), or empty. */
  readonly entriesPausedReason: string;
}

export interface RiskFacts {
  /** The vault's current day (`riskState.today`, days since 1970); its counters are for this day. */
  readonly day: number;
  readonly dayTrades: number;
  readonly dayNotional: bigint;
  readonly dayCost: bigint;
  readonly dayStartNav: bigint;
  readonly ladderStep: number;
  readonly lastHeartbeat: number;
}

export interface CardFacts {
  readonly chainId: number;
  readonly mode: Mode;
  readonly vault: string;
  readonly block: bigint;
  readonly blockTime: number;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  readonly cash: bigint;
  /**
   * The vault's own value at each pool's TWAP (`MandateVault.nav`), the figure its daily loss rule uses; null when the
   * vault cannot value itself (a held asset's TWAP is unavailable), which must not take the rest of the card down.
   */
  readonly navAtTwap: bigint | null;
  readonly paused: boolean;
  readonly entriesPaused: boolean;
  readonly positions: readonly PositionFacts[];
  readonly mandate: MandateFacts;
  readonly risk: RiskFacts;
  readonly roles: RolesFacts;
}

/** A price as an exact fraction: quote base units per asset base unit, num / den. */
export interface Price {
  readonly num: bigint;
  readonly den: bigint;
}

const Q96 = 2n ** 96n;

/** `TickMath.getSqrtRatioAtTick`, exact, as in Uniswap v3 (the pools' own maths). */
export function sqrtRatioAtTick(tick: number): bigint {
  const abs = BigInt(Math.abs(tick));
  if (abs > 887272n) throw new Error(`tick ${tick} is outside the pool's range`);
  let ratio = (abs & 0x1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  const steps: [bigint, bigint][] = [
    [0x2n, 0xfff97272373d413259a46990580e213an],
    [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
    [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
    [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
    [0x20n, 0xff973b41fa98c081472e6896dfb254c0n],
    [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
    [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n],
    [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
    [0x200n, 0xf987a7253ac413176f2b074cf7815e54n],
    [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
    [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n],
    [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
    [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n],
    [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
    [0x8000n, 0x31be135f97d08fd981231505542fcfa6n],
    [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
    [0x20000n, 0x5d6af8dedb81196699c329225ee604n],
    [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
    [0x80000n, 0x48a170391f7dc42444e8fa2n],
  ];
  for (const [bit, mul] of steps) if ((abs & bit) !== 0n) ratio = (ratio * mul) >> 128n;
  if (tick > 0) ratio = (2n ** 256n - 1n) / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** Quote base units per asset base unit at a tick, exactly. */
export function priceAtTick(tick: number, assetIsToken0: boolean): Price {
  const s = sqrtRatioAtTick(tick);
  // token1 per token0 = s^2 / 2^192
  return assetIsToken0 ? { num: s * s, den: Q96 * Q96 } : { num: Q96 * Q96, den: s * s };
}

/** The quote value of `qty` asset base units at a price, rounded down. */
export function valueAt(qty: bigint, p: Price): bigint {
  return (qty * p.num) / p.den;
}

export interface Mark {
  readonly value: bigint;
  readonly pnl: bigint;
}

export interface PositionLine {
  readonly asset: string;
  readonly symbol: string;
  readonly assetDecimals: number;
  readonly qty: bigint;
  readonly cost: bigint;
  readonly atPool: Mark;
  readonly atWorld: Mark | null;
  /** Quote per whole asset at each mark, for display. */
  readonly poolPrice: Price;
  readonly worldPrice: Price | null;
}

export interface Meter {
  /** A stable key ("trades today", "traded today", "cost today", "loss today"); the screen names it. */
  readonly label: string;
  readonly used: bigint;
  readonly limit: bigint;
}

export interface LiveCard {
  readonly chainId: number;
  /** Paper or live, read from the node: every figure on the card is labelled with it wherever it travels. */
  readonly mode: Mode;
  readonly vault: string;
  readonly block: string;
  readonly blockTime: number;
  readonly quoteSymbol: string;
  readonly quoteDecimals: number;
  readonly cash: bigint;
  readonly equityAtPool: bigint;
  readonly equityAtWorld: bigint | null;
  readonly navAtTwap: bigint | null;
  /** Today at the vault's own TWAP valuation, against the day's opening value; null until the vault opens the day. */
  readonly today: bigint | null;
  /** Why `today` is null, when it is. */
  readonly todayNote: Bilingual | null;
  readonly openPnlAtPool: bigint;
  readonly openPnlAtWorld: bigint | null;
  readonly positions: readonly PositionLine[];
  readonly meters: readonly Meter[];
  /** "agent stopped" is the vault's dead-man rule at this block: the agent's heartbeat is older than the mandate allows. */
  readonly state: "trading" | "paused" | "entries paused" | "limits expired" | "agent stopped";
  readonly ladderStep: number;
  readonly lastHeartbeat: number;
  /** The strip's facts: the limits line, who may act, the agent's key and its gas, why entries are paused. */
  readonly strip: {
    readonly maxTradeQuote: bigint;
    readonly maxTradesPerDay: number;
    readonly dailyLossBps: number;
    readonly stopLossBps: number;
    readonly expiry: number;
    readonly heartbeatTimeout: number;
    readonly symbols: readonly string[];
    readonly roles: RolesFacts;
    readonly paused: boolean;
    readonly entriesPaused: boolean;
  };
  /** One sentence on why the two marks differ, or why there is only one; null with no positions. */
  readonly marksLine: Bilingual | null;
}

export function buildCard(f: CardFacts): LiveCard {
  const lines: PositionLine[] = f.positions
    .filter((p) => p.qty > 0n)
    .map((p) => {
      const poolPrice = priceAtTick(p.poolTick, p.assetIsToken0);
      const worldPrice = p.worldFresh ? priceAtTick(p.worldTick, p.assetIsToken0) : null;
      const atPool = valueAt(p.qty, poolPrice);
      const atWorld = worldPrice === null ? null : valueAt(p.qty, worldPrice);
      return {
        asset: p.asset,
        symbol: p.symbol,
        assetDecimals: p.assetDecimals,
        qty: p.qty,
        cost: p.cost,
        poolPrice,
        worldPrice,
        atPool: { value: atPool, pnl: atPool - p.cost },
        atWorld: atWorld === null ? null : { value: atWorld, pnl: atWorld - p.cost },
      };
    });
  const sum = (xs: bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);
  const allWorld = lines.every((l) => l.atWorld !== null);
  const equityAtPool = f.cash + sum(lines.map((l) => l.atPool.value));
  const equityAtWorld = allWorld ? f.cash + sum(lines.map((l) => (l.atWorld as Mark).value)) : null;
  const openPnlAtPool = sum(lines.map((l) => l.atPool.pnl));
  const openPnlAtWorld = allWorld ? sum(lines.map((l) => (l.atWorld as Mark).pnl)) : null;
  // the vault opens a day (its opening value) at its first trade or checkpoint of that UTC day; before that there is no
  // baseline, and "today" is unknown rather than the whole balance
  const isToday = f.risk.day === Math.floor(f.blockTime / 86_400);
  const nav = f.navAtTwap;
  const dayOpen = isToday && f.risk.dayStartNav > 0n;
  const lossLimit = dayOpen ? (f.risk.dayStartNav * BigInt(f.mandate.dailyLossBps)) / 10_000n : null;
  const lossToday = dayOpen && nav !== null && f.risk.dayStartNav > nav ? f.risk.dayStartNav - nav : 0n;
  // the vault keeps its counters for the day it last rolled to: until it rolls to today, today's use is nothing yet
  const used = (v: bigint): bigint => (isToday ? v : 0n);
  const todayNote: Bilingual | null = !dayOpen
    ? {
        en: "the vault has not opened today yet: it does at its first trade or checkpoint",
        ko: "금고가 아직 오늘을 시작하지 않았습니다: 첫 거래나 체크포인트에서 시작합니다",
      }
    : nav === null
      ? {
          en: "the vault cannot value itself at its TWAP just now (a pool's price history is not available)",
          ko: "지금 금고가 시간가중 가격으로 자기 가치를 계산할 수 없습니다(풀의 가격 기록 없음)",
        }
      : null;
  return {
    chainId: f.chainId,
    mode: f.mode,
    vault: f.vault,
    block: f.block.toString(),
    blockTime: f.blockTime,
    quoteSymbol: f.quoteSymbol,
    quoteDecimals: f.quoteDecimals,
    cash: f.cash,
    equityAtPool,
    equityAtWorld,
    navAtTwap: nav,
    today: dayOpen && nav !== null ? nav - f.risk.dayStartNav : null,
    todayNote,
    openPnlAtPool,
    openPnlAtWorld,
    positions: lines,
    meters: [
      { label: "trades today", used: used(BigInt(f.risk.dayTrades)), limit: BigInt(f.mandate.maxTradesPerDay) },
      { label: "traded today", used: used(f.risk.dayNotional), limit: f.mandate.dailyNotionalQuote },
      { label: "cost today", used: used(f.risk.dayCost), limit: f.mandate.dailyCostQuote },
      ...(lossLimit === null || nav === null ? [] : [{ label: "loss today", used: lossToday, limit: lossLimit }]),
    ],
    state: f.paused
      ? "paused"
      : f.mandate.expiry <= f.blockTime
        ? "limits expired"
        : f.entriesPaused
          ? "entries paused"
          : deadMan(f)
            ? "agent stopped"
            : "trading",
    ladderStep: f.risk.ladderStep,
    lastHeartbeat: f.risk.lastHeartbeat,
    marksLine: marksLine(lines, openPnlAtPool, openPnlAtWorld, f.quoteDecimals, f.quoteSymbol),
    strip: {
      maxTradeQuote: f.mandate.maxTradeQuote,
      maxTradesPerDay: f.mandate.maxTradesPerDay,
      dailyLossBps: f.mandate.dailyLossBps,
      stopLossBps: f.mandate.stopLossBps,
      expiry: f.mandate.expiry,
      heartbeatTimeout: f.mandate.heartbeatTimeout,
      symbols: f.positions.map((p) => p.symbol),
      roles: f.roles,
      paused: f.paused,
      entriesPaused: f.entriesPaused,
    },
  };
}

/** Base units as a decimal string with `decimals` places shown at most `shown`, rounded toward zero. */
export function formatUnits(v: bigint, decimals: number, shown = 2): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 10n ** BigInt(decimals);
  const frac = (a % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").slice(0, shown);
  const body = `${whole.toLocaleString("en-US")}${shown > 0 ? `.${frac.padEnd(shown, "0")}` : ""}`;
  return neg ? `−${body}` : body;
}

/**
 * The vault's dead-man rule (`VaultPricing.stopReason`), at the block read: it covers a running agent that went silent,
 * never an owner who revoked the agent or never set one, and is off when the timeout is zero.
 */
export function deadMan(f: {
  readonly blockTime: number;
  readonly mandate: { readonly heartbeatTimeout: number };
  readonly risk: { readonly lastHeartbeat: number };
  readonly roles: { readonly agent: string };
}): boolean {
  return (
    f.mandate.heartbeatTimeout !== 0 &&
    !/^0x0{40}$/i.test(f.roles.agent) &&
    f.risk.lastHeartbeat !== 0 &&
    f.blockTime > f.risk.lastHeartbeat + f.mandate.heartbeatTimeout
  );
}

function marksLine(
  lines: readonly PositionLine[],
  atPool: bigint,
  atWorld: bigint | null,
  decimals: number,
  symbol: string,
): Bilingual | null {
  if (lines.length === 0) return null;
  if (atWorld === null)
    return {
      en: "The world price on chain is stale, so only the pool's price marks the positions.",
      ko: "체인의 외부 가격이 오래되어 풀 가격으로만 포지션을 평가합니다.",
    };
  const gap = atWorld - atPool;
  if (gap === 0n)
    return {
      en: "The pool and the world price agree on these holdings.",
      ko: "이 보유분에 대해 풀과 외부 가격이 같습니다.",
    };
  const amount = `${formatUnits(gap < 0n ? -gap : gap, decimals)} ${symbol}`;
  return gap > 0n
    ? {
        en: `HSKSwap values these holdings ${amount} below the world price: selling here would get less than elsewhere.`,
        ko: `HSKSwap은 이 보유분을 외부 가격보다 ${amount} 낮게 평가합니다: 여기서 팔면 다른 곳보다 적게 받습니다.`,
      }
    : {
        en: `HSKSwap values these holdings ${amount} above the world price: the pool is dearer than elsewhere.`,
        ko: `HSKSwap은 이 보유분을 외부 가격보다 ${amount} 높게 평가합니다: 풀이 다른 곳보다 비쌉니다.`,
      };
}

/** A price as quote units per whole asset, with `shown` decimals, rounded toward zero. */
export function formatPrice(p: Price, assetDecimals: number, quoteDecimals: number, shown = 4): string {
  // quote base per asset base -> quote whole per asset whole: x * 10^assetDecimals / 10^quoteDecimals
  const scaled = (p.num * 10n ** BigInt(assetDecimals) * 10n ** BigInt(shown)) / (p.den * 10n ** BigInt(quoteDecimals));
  return formatUnits(scaled, shown, shown);
}
