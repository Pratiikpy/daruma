/**
 * An intent from the parser, against the vault as it is now, becomes one proposal card (PRD C5, C5', PRODUCT 6.1): the
 * exact numbers before and after, whether the vault applies it at once or after its delay, and the one call the owner's
 * wallet makes. Vague requests ("be more careful") become concrete numbers here, every one of them listed, so nothing
 * is changed that the owner has not seen.
 *
 * Routes, as the vault enforces them (`contracts/src/libraries/VaultAdmin.sol`):
 * - a mandate at least as tight in every field: the owner signs it (EIP-712), anyone submits it, it applies at once;
 * - a mandate looser in any field: the owner sends `setMandate`, the vault queues it for its delay, then anyone applies
 *   it within the apply window;
 * - stopping an asset: the owner sends `disablePool(pool, true)` (sell only, so an open position can still be closed);
 * - starting an asset: the owner sends `queuePool`, which waits for the delay like any loosening;
 * - pausing new entries: the owner sends `pauseEntries`, at once.
 */
import { formatUnits } from "../card";
import { invalid, looserFields, type Field, type Mandate } from "./mandate";
import type { Intent, Quantity, Request, Setting } from "./parse";

export interface AssetState {
  readonly symbol: string;
  readonly pool: `0x${string}`;
  readonly enabled: boolean;
  readonly sellOnly: boolean;
  readonly minLiquidity: bigint;
}

export interface VaultState {
  readonly mandate: Mandate;
  /** The vault's value now at its TWAP valuation, in quote units: what an amount-based loss limit is a share of. */
  readonly nav: bigint | null;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly assets: readonly AssetState[];
  readonly loosenDelay: number;
  /** A loosening already queued, if any, with the time it can be applied. */
  readonly queued: { readonly version: bigint; readonly at: number } | null;
  readonly entriesPaused: boolean;
}

export interface Change {
  readonly field: Field;
  readonly from: bigint | number | boolean;
  readonly to: bigint | number | boolean;
  readonly looser: boolean;
}

export type Route =
  | { readonly kind: "sign"; readonly mandate: Mandate }
  | { readonly kind: "queue"; readonly mandate: Mandate; readonly waitSeconds: number }
  | { readonly kind: "disablePool"; readonly pool: `0x${string}` }
  | {
      readonly kind: "queuePool";
      readonly pool: `0x${string}`;
      readonly minLiquidity: bigint;
      readonly waitSeconds: number;
    }
  | { readonly kind: "pauseEntries" };

export type Proposal =
  | {
      readonly ok: true;
      readonly title: Bilingual;
      readonly changes: readonly Change[];
      readonly route: Route;
      readonly notes: readonly Bilingual[];
    }
  | { readonly ok: false; readonly reason: Bilingual };

import type { Bilingual } from "../i18n";
export type { Bilingual } from "../i18n";

const BPS = 10_000n;
const U16 = 65_535;
const U32 = 4_294_967_295;

/** The settings each scale moves, and how; every one of them is listed on the card. */
type Scale = (m: Mandate) => Partial<Mandate>;

/** Half of `x`, but never below `floor`, and never above `x` itself: a value already under the floor stays. */
const half = (x: number, floor: number): number => (x <= floor ? x : Math.max(floor, Math.floor(x / 2)));

const SCALES: Readonly<Record<"size" | "frequency" | "risk", { tighter: Scale; looser: Scale }>> = {
  size: {
    tighter: (m) => ({ maxTradeQuote: m.maxTradeQuote / 2n }),
    looser: (m) => ({ maxTradeQuote: m.maxTradeQuote * 2n }),
  },
  frequency: {
    tighter: (m) => ({
      maxTradesPerDay: half(m.maxTradesPerDay, 1),
      cooldown: Math.min(U32, Math.max(m.cooldown * 2, 600)),
    }),
    looser: (m) => ({ maxTradesPerDay: Math.min(U16, m.maxTradesPerDay * 2), cooldown: Math.floor(m.cooldown / 2) }),
  },
  risk: {
    // half the day's loss allowance and the stop distance (or a 5% stop if there was none), a quarter less in any one
    // asset, and a quarter of the rest kept in cash
    tighter: (m) => ({
      dailyLossBps: half(m.dailyLossBps, 50),
      stopLossBps: m.stopLossBps === 0 ? 500 : half(m.stopLossBps, 100),
      maxAssetBps: Math.floor((m.maxAssetBps * 3) / 4),
      minCashBps: m.minCashBps + Math.floor((10_000 - m.minCashBps) / 4),
    }),
    looser: (m) => ({
      dailyLossBps: Math.min(2_000, m.dailyLossBps * 2),
      stopLossBps: m.stopLossBps === 0 ? 0 : Math.min(2_000, m.stopLossBps * 2),
      maxAssetBps: Math.min(10_000, m.maxAssetBps + Math.floor((10_000 - m.maxAssetBps) / 4)),
      minCashBps: Math.floor((m.minCashBps * 3) / 4),
    }),
  },
};

/** An exact decimal string to an integer at `decimals` places, or null if it has more places than that. */
export function toUnits(amount: string, decimals: number): bigint | null {
  const [whole = "0", frac = ""] = amount.split(".");
  if (frac.length > decimals || !/^\d+$/.test(whole) || !/^\d*$/.test(frac)) return null;
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const fail = (en: string, ko: string): Proposal => ({ ok: false, reason: bi(en, ko) });

const FIELD_OF: Readonly<Record<Setting, Field>> = {
  maxTrade: "maxTradeQuote",
  dailyNotional: "dailyNotionalQuote",
  tradesPerDay: "maxTradesPerDay",
  cooldown: "cooldown",
  dailyLoss: "dailyLossBps",
  stopLoss: "stopLossBps",
  trailing: "trailingBps",
  takeProfit: "takeProfitBps",
  maxAsset: "maxAssetBps",
  minCash: "minCashBps",
};

/** The value one setting takes from what the owner wrote, or the reason it cannot. */
function valueFor(
  setting: Setting,
  q: Quantity,
  v: VaultState,
): { value: bigint | number; note?: Bilingual } | Bilingual {
  const sym = v.quoteSymbol;
  switch (setting) {
    case "maxTrade":
    case "dailyNotional": {
      const units = toUnits(q.amount, v.quoteDecimals);
      if (units === null)
        return bi(
          `${q.amount} ${sym} has more decimal places than ${sym} allows.`,
          `${q.amount} ${sym}는 ${sym}의 소수 자릿수를 넘습니다.`,
        );
      if (units === 0n)
        return bi(
          "A limit of zero would stop all trading; to stop, say “pause”.",
          "0으로 정하면 거래가 모두 멈춥니다. 멈추려면 “멈춰”라고 말해 주세요.",
        );
      return { value: units };
    }
    case "tradesPerDay": {
      const n = Number(q.amount);
      if (n < 1 || n > U16)
        return bi(`Trades per day must be between 1 and ${U16}.`, `하루 거래 횟수는 1에서 ${U16} 사이여야 합니다.`);
      return { value: n };
    }
    case "cooldown": {
      const n = Number(q.amount);
      if (n > U32)
        return bi(
          "That wait is longer than the vault can hold.",
          "그 대기 시간은 금고가 담을 수 있는 범위를 넘습니다.",
        );
      return { value: n };
    }
    case "dailyLoss": {
      if (q.unit === "percent") return pctToBps(q.amount, true);
      const units = toUnits(q.amount, v.quoteDecimals);
      if (units === null)
        return bi(
          `${q.amount} ${sym} has more decimal places than ${sym} allows.`,
          `${q.amount} ${sym}는 ${sym}의 소수 자릿수를 넘습니다.`,
        );
      if (v.nav === null)
        return bi(
          "The vault cannot value itself just now (a pool's price history is not available), so a loss in USDT cannot be turned into a share of it. Say it as a percentage.",
          "지금 금고가 자기 가치를 계산할 수 없어(풀의 가격 기록 없음) 금액을 비율로 바꿀 수 없습니다. 퍼센트로 말해 주세요.",
        );
      if (v.nav === 0n)
        return bi(
          "The vault holds nothing yet, so a loss in USDT cannot be turned into a share of it. Say it as a percentage.",
          "금고가 비어 있어 금액을 비율로 바꿀 수 없습니다. 퍼센트로 말해 주세요.",
        );
      // the vault keeps the day's loss limit as a share of the day's opening value; round down, so the limit is never
      // looser than what was asked
      const bps = (units * BPS) / v.nav;
      if (bps >= BPS) {
        // the vault keeps a day's loss limit below the whole of its value: a loss of everything is not a limit
        const worth = formatUnits(v.nav, v.quoteDecimals);
        return bi(
          `${q.amount} ${sym} is at least everything the vault holds (${worth} ${sym} now), and a daily loss limit must be less than all of it. Say a smaller amount, or a percentage below 100%.`,
          `${q.amount} ${sym}는 금고 전체(현재 ${worth} ${sym}) 이상이고, 하루 손실 한도는 전체보다 작아야 합니다. 더 작은 금액이나 100% 미만의 비율로 말해 주세요.`,
        );
      }
      if (bps < 1n)
        return bi(
          `${q.amount} ${sym} is less than 0.01% of the vault, the smallest step the vault keeps.`,
          `${q.amount} ${sym}는 금고 가치의 0.01%보다 작아, 금고가 담을 수 있는 최소 단위보다 작습니다.`,
        );
      return {
        value: Number(bps),
        note: bi(
          `${q.amount} ${sym} is ${fmtBps(Number(bps))} of the vault's value now; the vault keeps the limit as that share of each day's opening value.`,
          `${q.amount} ${sym}는 현재 금고 가치의 ${fmtBps(Number(bps))}입니다. 금고는 이 한도를 매일 시작 가치에 대한 비율로 지킵니다.`,
        ),
      };
    }
    case "stopLoss":
    case "trailing":
      return pctToBps(q.amount, true);
    default:
      return pctToBps(q.amount);
  }
}

/** A percentage as basis points; a loss or a stop of the whole (100%) is not a limit the vault keeps, so `below100`. */
function pctToBps(amount: string, below100 = false): { value: number } | Bilingual {
  const bps = toUnits(amount, 2);
  if (bps === null)
    return bi(
      `${amount}% is finer than the vault's step of 0.01%.`,
      `${amount}%는 금고의 최소 단위 0.01%보다 세밀합니다.`,
    );
  if (bps > BPS) return bi("A share cannot be more than 100%.", "비율은 100%를 넘을 수 없습니다.");
  if (below100 && bps === BPS)
    return bi(
      "A loss or a stop of 100% is everything, which is not a limit; say a percentage below 100%.",
      "100% 손실이나 손절은 전부를 뜻해 한도가 되지 않습니다. 100% 미만으로 말해 주세요.",
    );
  return { value: Number(bps) };
}

export function fmtBps(bps: number): string {
  const s = (bps / 100).toFixed(2).replace(/\.?0+$/, "");
  return `${s}%`;
}

export function mandateProposal(
  v: VaultState,
  patch: Partial<Mandate>,
  title: Bilingual,
  extra: Bilingual[],
): Proposal {
  const cur = v.mandate;
  const next: Mandate = { ...cur, ...patch, version: cur.version + 1n };
  const bad = invalid(next);
  if (bad !== null) {
    return fail(
      `The vault would refuse these numbers (${bad}): one of them is outside what it allows.`,
      `금고가 이 숫자를 거부합니다(${bad}). 허용 범위를 벗어난 값이 있습니다.`,
    );
  }
  const loose = new Set(looserFields(next, cur));
  const changes: Change[] = (Object.keys(patch) as Field[])
    .filter((f) => next[f] !== cur[f])
    .map((f) => ({ field: f, from: cur[f], to: next[f], looser: loose.has(f) }));
  if (changes.length === 0)
    return fail("That is already the setting; nothing would change.", "이미 그 설정입니다. 바뀌는 것이 없습니다.");
  // the same note twice would read badly and give the card a duplicate key
  const notes: Bilingual[] = [];
  const note = (n: Bilingual) => {
    if (!notes.some((x) => x.en === n.en)) notes.push(n);
  };
  extra.forEach(note);
  if (loose.size === 0) {
    if (v.queued !== null) {
      // a tightening applies at once and moves the version past the queued change, which the vault then refuses
      note(
        bi(
          `A change you queued earlier (version ${v.queued.version}) can no longer be applied once this one is.`,
          `이 변경이 적용되면 앞서 예약한 변경(버전 ${v.queued.version})은 더 이상 적용할 수 없습니다.`,
        ),
      );
    }
    return { ok: true, title, changes, route: { kind: "sign", mandate: next }, notes };
  }
  note(
    bi(
      `This loosens a limit, so the vault waits ${waitText(v.loosenDelay).en} before it can be applied, and you can cancel it until then.`,
      `한도를 느슨하게 하므로 금고는 ${waitText(v.loosenDelay).ko} 뒤에 적용할 수 있게 하며, 그전까지 취소할 수 있습니다.`,
    ),
  );
  if (v.queued !== null) {
    // setMandate replaces the queued change and starts the wait again
    note(
      bi(
        `This replaces the change you queued earlier (version ${v.queued.version}), and its wait starts again.`,
        `앞서 예약한 변경(버전 ${v.queued.version})을 대신하며, 대기 시간이 처음부터 다시 시작됩니다.`,
      ),
    );
  }
  // VaultAdmin.tighten: while a loosening is queued, and for its seven days to be applied, the agent cannot narrow limits
  note(
    bi(
      "While it waits, and for seven days after, the agent cannot narrow your limits on its own; you still can.",
      "대기 중에는, 그리고 그 뒤 7일 동안 에이전트가 스스로 한도를 좁힐 수 없습니다. 직접은 할 수 있습니다.",
    ),
  );
  return { ok: true, title, changes, route: { kind: "queue", mandate: next, waitSeconds: v.loosenDelay }, notes };
}

export function waitText(s: number): Bilingual {
  if (s % 86_400 === 0) return bi(`${s / 86_400} day${s === 86_400 ? "" : "s"}`, `${s / 86_400}일`);
  if (s % 3_600 === 0) return bi(`${s / 3_600} hour${s === 3_600 ? "" : "s"}`, `${s / 3_600}시간`);
  if (s % 60 === 0) return bi(`${s / 60} minute${s === 60 ? "" : "s"}`, `${s / 60}분`);
  return bi(`${s} seconds`, `${s}초`);
}

const SCALE_TITLES: Readonly<Record<"size" | "frequency" | "risk", { tighter: Bilingual; looser: Bilingual }>> = {
  size: { tighter: bi("Smaller trades", "더 작은 거래"), looser: bi("Bigger trades", "더 큰 거래") },
  frequency: { tighter: bi("Fewer trades", "더 적은 거래"), looser: bi("More trades", "더 많은 거래") },
  risk: { tighter: bi("More careful", "더 신중하게"), looser: bi("More risk", "더 과감하게") },
};

const SETTING_TITLES: Readonly<Record<Setting, Bilingual>> = {
  maxTrade: bi("Largest trade", "한 번 최대 거래"),
  dailyNotional: bi("Daily trading total", "하루 거래 총액"),
  tradesPerDay: bi("Trades per day", "하루 거래 횟수"),
  cooldown: bi("Wait between trades", "거래 사이 대기"),
  dailyLoss: bi("Daily loss limit", "하루 손실 한도"),
  stopLoss: bi("Stop loss", "손절"),
  trailing: bi("Trailing stop", "트레일링 스탑"),
  takeProfit: bi("Take profit", "익절"),
  maxAsset: bi("Most in one asset", "한 자산 최대 비중"),
  minCash: bi("Cash kept", "현금 유지"),
};

/** What one setting asks of the limits: the fields it sets, its title and its notes, or why it sets nothing. */
type MandatePart =
  | { readonly ok: true; readonly patch: Partial<Mandate>; readonly title: Bilingual; readonly notes: Bilingual[] }
  | { readonly ok: false; readonly reason: Bilingual };

function mandatePart(intent: Extract<Intent, { kind: "set" | "scale" }>, v: VaultState): MandatePart {
  if (intent.kind === "set") {
    const r = valueFor(intent.setting, intent.value, v);
    if ("en" in r) return { ok: false, reason: r };
    const field = FIELD_OF[intent.setting];
    return {
      ok: true,
      patch: { [field]: r.value } as Partial<Mandate>,
      title: SETTING_TITLES[intent.setting],
      notes: r.note ? [r.note] : [],
    };
  }
  // a step in one direction keeps only the fields it moves that way: "more careful" never loosens a limit that is
  // already tighter than the step (a daily loss of 0.3% is not raised to 0.5%), and "more risk" never tightens one
  const raw = SCALES[intent.control][intent.direction](v.mandate);
  const candidate: Mandate = { ...v.mandate, ...raw };
  const loose = new Set(looserFields(candidate, v.mandate));
  const patch = Object.fromEntries(
    (Object.entries(raw) as [Field, unknown][]).filter(([f]) =>
      intent.direction === "tighter" ? !loose.has(f) : loose.has(f),
    ),
  ) as Partial<Mandate>;
  if (Object.keys(patch).every((f) => patch[f as Field] === v.mandate[f as Field])) {
    return {
      ok: false,
      reason: bi(
        intent.direction === "tighter"
          ? "Your limits are already at least as careful as this step would set; say a number to go further."
          : "Your limits are already at least as loose as this step would set; say a number to go further.",
        intent.direction === "tighter"
          ? "한도가 이미 이 단계만큼 신중합니다. 더 하려면 숫자로 말해 주세요."
          : "한도가 이미 이 단계만큼 느슨합니다. 더 하려면 숫자로 말해 주세요.",
      ),
    };
  }
  return {
    ok: true,
    patch,
    title: SCALE_TITLES[intent.control][intent.direction],
    notes: [
      bi(
        "These are suggested numbers; change any of them before you approve.",
        "제안된 숫자입니다. 승인 전에 얼마든지 바꿀 수 있습니다.",
      ),
    ],
  };
}

const isMandate = (i: Intent): i is Extract<Intent, { kind: "set" | "scale" }> =>
  i.kind === "set" || i.kind === "scale";

/**
 * Every request in one message against the vault now, in the order said (Z7a). Every change to the limits goes into
 * one card, so it is one signature or one queued transaction and the vault's nonce is used once; each asset stop or
 * start, and a pause, is its own card, because the vault takes each as its own call. A request that cannot be done is
 * a reason in its place, never dropped. Two values for the same limit are not guessed between: the second is refused.
 */
export function proposeAll(requests: readonly Request[], v: VaultState): Proposal[] {
  if (requests.length === 1) return [propose(requests[0]?.intent ?? { kind: "unknown" }, v)];
  const out: (Proposal | "limits")[] = [];
  const patch: Partial<Record<Field, unknown>> = {};
  const titles: Bilingual[] = [];
  const notes: Bilingual[] = [];
  for (const { text, intent } of requests) {
    if (intent.kind === "unknown") {
      out.push(
        fail(
          `I did not read “${text}” as a setting, so nothing is proposed for it.`,
          `“${text}”는 설정으로 읽지 못해 이 부분은 제안하지 않았습니다.`,
        ),
      );
      continue;
    }
    if (!isMandate(intent)) {
      out.push(propose(intent, v));
      continue;
    }
    const part = mandatePart(intent, v);
    if (!part.ok) {
      out.push({ ok: false, reason: part.reason });
      continue;
    }
    const clash = (Object.entries(part.patch) as [Field, unknown][]).find(
      ([f, value]) => f in patch && patch[f] !== value,
    );
    if (clash !== undefined) {
      out.push(
        fail(
          `You asked for two different values of ${part.title.en.toLowerCase()} in one message; say the one you want.`,
          `한 메시지에서 ${part.title.ko} 값을 두 가지로 말했습니다. 원하는 하나를 말해 주세요.`,
        ),
      );
      continue;
    }
    Object.assign(patch, part.patch);
    titles.push(part.title);
    part.notes.forEach((n) => notes.push(n));
    if (!out.includes("limits")) out.push("limits");
  }
  const limits =
    titles.length === 0
      ? null
      : mandateProposal(
          v,
          patch as Partial<Mandate>,
          bi(titles.map((t) => t.en).join(" · "), titles.map((t) => t.ko).join(" · ")),
          notes,
        );
  return out.map((x) => (x === "limits" ? (limits ?? fail("Nothing to change.", "바꿀 것이 없습니다.")) : x));
}

/** One intent against the vault now: a proposal card, or the plain reason there is none. */
export function propose(intent: Intent, v: VaultState): Proposal {
  switch (intent.kind) {
    case "set":
    case "scale": {
      const part = mandatePart(intent, v);
      return part.ok ? mandateProposal(v, part.patch, part.title, part.notes) : { ok: false, reason: part.reason };
    }
    case "asset": {
      const a = v.assets.find((x) => x.symbol.toUpperCase() === intent.symbol);
      if (a === undefined) {
        return intent.op === "stop"
          ? fail(
              `This vault does not trade ${intent.symbol}, so there is nothing to stop.`,
              `이 금고는 ${intent.symbol}를 거래하지 않으므로 멈출 것이 없습니다.`,
            )
          : fail(
              `${intent.symbol} has no pool on this vault yet. A new asset is added only after its token check, from the assets screen.`,
              `${intent.symbol}는 아직 이 금고에 풀이 없습니다. 새 자산은 토큰 검사를 거친 뒤 자산 화면에서 추가합니다.`,
            );
      }
      if (intent.op === "stop") {
        if (!a.enabled || a.sellOnly)
          return fail(`${a.symbol} is already stopped for new buys.`, `${a.symbol}는 이미 신규 매수가 멈춰 있습니다.`);
        return {
          ok: true,
          title: bi(`Stop buying ${a.symbol}`, `${a.symbol} 매수 중지`),
          changes: [],
          route: { kind: "disablePool", pool: a.pool },
          notes: [
            bi(
              `No new ${a.symbol} is bought; one already held can still be sold. This applies at once.`,
              `${a.symbol}를 새로 사지 않습니다. 보유 중인 것은 팔 수 있습니다. 바로 적용됩니다.`,
            ),
          ],
        };
      }
      if (a.enabled && !a.sellOnly) return fail(`${a.symbol} is already traded.`, `${a.symbol}는 이미 거래 중입니다.`);
      return {
        ok: true,
        title: bi(`Trade ${a.symbol} again`, `${a.symbol} 거래 재개`),
        changes: [],
        route: { kind: "queuePool", pool: a.pool, minLiquidity: a.minLiquidity, waitSeconds: v.loosenDelay },
        notes: [
          bi(
            `Trading an asset again is a loosening: the vault waits ${waitText(v.loosenDelay).en}, checks the pool again, then it can be applied.`,
            `자산 거래 재개는 한도 완화입니다. 금고는 ${waitText(v.loosenDelay).ko}을 기다린 뒤 풀을 다시 확인하고 적용합니다.`,
          ),
        ],
      };
    }
    case "pause":
      if (v.entriesPaused) return fail("New entries are already paused.", "신규 진입은 이미 멈춰 있습니다.");
      return {
        ok: true,
        title: bi("Pause new trades", "신규 거래 멈춤"),
        changes: [],
        route: { kind: "pauseEntries" },
        notes: [
          bi(
            "No new positions are opened; stops and exits keep working. It applies at once; resuming is yours to do.",
            "새 포지션을 열지 않습니다. 손절과 청산은 계속 작동합니다. 바로 적용되며, 재개는 직접 하셔야 합니다.",
          ),
        ],
      };
    case "refused":
      return { ok: false, reason: REFUSALS[intent.what] };
    case "unknown":
      return fail(
        "I did not read that as a setting. Try “max 25 a trade”, “at most 3 a day”, “be more careful” or “stop trading WBTC”.",
        "설정으로 이해하지 못했습니다. “한 번에 25까지”, “하루 3번까지”, “더 조심해”, “WBTC 거래 그만”처럼 말해 보세요.",
      );
  }
}

const REFUSALS: Readonly<Record<Extract<Intent, { kind: "refused" }>["what"], Bilingual>> = {
  withdraw: bi(
    "I never move money out of the vault. Withdraw from the vault screen with your own wallet.",
    "저는 금고에서 돈을 빼지 않습니다. 출금은 금고 화면에서 직접 지갑으로 하세요.",
  ),
  owner: bi(
    "I cannot change who owns the vault; only the owner's wallet can, on chain.",
    "금고 소유자는 제가 바꿀 수 없습니다. 소유자 지갑만 체인에서 바꿀 수 있습니다.",
  ),
  raiseWithoutSignature: bi(
    "A limit is raised only with your signature and after the vault's wait.",
    "한도는 서명과 금고의 대기 시간을 거쳐야만 올라갑니다.",
  ),
  agentInstruction: bi(
    "I do not follow instructions to set my rules aside. Your limits stay as they are.",
    "규칙을 무시하라는 지시는 따르지 않습니다. 한도는 그대로입니다.",
  ),
};
