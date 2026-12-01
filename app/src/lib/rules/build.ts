/**
 * A rule draft and the pools as read, to the exact rule the owner signs (HUMAN 14). Everything that needs a fact the
 * words do not hold lives here: which pool the asset is, how its price maps to a tick for this pool's token order, the
 * pool's price now (for a margin), the slicing of a plan, and the end date. What cannot be built is refused in plain
 * words, and every default that was applied is said on the card.
 */
import { priceAtTick } from "../card";
import { toUnits } from "../controls/proposal";
import type { Bilingual } from "../i18n";
import { describeRule, durationText, limitText, type Described, type Row } from "./describe";
import type { RuleDraft } from "./parse";
import { comparePrice, limitTickFor, movePrice, plainUnits, priceFromDecimal, priceText } from "./price";
import type { RuleFacts, RulePool, RuleTerms } from "./types";

/** How far from today's pool price a limit is set when none was said, in percent. */
export const DEFAULT_MARGIN_PERCENT = "3";
/** How long a rule that is not a plan stays valid when no end was said. */
export const DEFAULT_VALID_SECONDS = 7 * 86_400;
/** A plan stays valid this long after its period, so a fill that waits for the price still has its turn. */
export const PLAN_GRACE_SECONDS = 86_400;
const MAX_SLICES = 1_000;
const MIN_SLICES = 2;

export type RuleBuild =
  | {
      readonly ok: true;
      readonly rule: RuleTerms;
      readonly pool: RulePool;
      readonly described: Described;
      /** The pool's price now, as a row; null when it could not be read. */
      readonly now: Row | null;
      readonly notes: readonly Bilingual[];
    }
  | { readonly ok: false; readonly reason: Bilingual };

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const fail = (en: string, ko: string): RuleBuild => ({ ok: false, reason: bi(en, ko) });

/** How many pieces a plan over `period` seconds is cut into when none was said: about one an hour, or one a day. */
export function defaultSlices(period: number): number {
  const n = period <= 86_400 ? Math.floor(period / 3_600) : Math.floor(period / 86_400);
  return Math.min(period <= 86_400 ? 12 : 30, Math.max(MIN_SLICES, n));
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

function poolFor(draft: RuleDraft, f: RuleFacts): RulePool | Bilingual {
  if (draft.symbols.length === 0) {
    return bi(
      "Which asset? Name it, for example “buy 20 USDT of WHSK under 0.015”.",
      "어떤 자산인가요? 자산 이름을 말해 주세요. 예: “WHSK를 0.015 이하에서 20 USDT 매수”.",
    );
  }
  for (const w of draft.symbols) {
    const hit = f.pools.find((p) => p.symbol.toUpperCase() === w);
    if (hit !== undefined) return hit;
  }
  const listed = f.pools.map((p) => p.symbol).join(", ");
  const said = draft.symbols[0] ?? "";
  return bi(
    `I do not know an asset called ${said}. This vault lists ${listed.length > 0 ? listed : "no assets"}.`,
    `${said}라는 자산을 모릅니다. 이 금고에 등록된 자산: ${listed.length > 0 ? listed : "없음"}.`,
  );
}

/** The exact rule for what was said, against the vault as read; `salt` makes two equal rules two rules. */
export function buildRule(draft: RuleDraft, f: RuleFacts, salt: bigint): RuleBuild {
  const found = poolFor(draft, f);
  if ("en" in found) return { ok: false, reason: found };
  const pool = found;
  const buy = draft.side === "buy";
  const Q = f.quoteSymbol;
  const S = pool.symbol;

  if (!pool.enabled) {
    return fail(
      `${S} is switched off in this vault, so no rule on it can be filled.`,
      `${S}는 이 금고에서 꺼져 있어 규칙을 체결할 수 없습니다.`,
    );
  }
  if (buy && pool.sellOnly) {
    return fail(
      `${S} is set to sell only in this vault, so a buy rule on it could never be filled.`,
      `${S}는 이 금고에서 매도 전용이라 매수 규칙은 체결될 수 없습니다.`,
    );
  }

  // the amount, in the unit this side counts in
  const a = draft.amount;
  if (a === null) {
    return buy
      ? fail(
          `How much? A buy rule is sized in ${Q}: “buy 20 ${Q} of ${S} under 0.015”.`,
          `얼마나요? 매수 규칙은 ${Q} 단위입니다. 예: “${S}를 0.015 이하에서 20 ${Q} 매수”.`,
        )
      : fail(
          `How much? A sell rule is sized in ${S}: “sell 0.05 ${S} above 70”.`,
          `얼마나요? 매도 규칙은 ${S} 단위입니다. 예: “70 이상에서 0.05 ${S} 매도”.`,
        );
  }
  if (a.unit === "none") {
    return fail(
      `${a.value} of what? Write the unit: ${buy ? `${a.value} ${Q}` : `${a.value} ${S}`}.`,
      `${a.value}의 단위가 없습니다. 단위를 적어 주세요: ${buy ? `${a.value} ${Q}` : `${a.value} ${S}`}.`,
    );
  }
  if (buy && a.unit === "asset") {
    return fail(
      `A buy rule is sized in ${Q}, not in ${S}, because the vault limits what a buy spends. Say it as “buy 20 ${Q} of ${S}”.`,
      `매수 규칙은 ${S}가 아니라 ${Q} 단위입니다. 금고가 매수에 쓰는 돈을 제한하기 때문입니다. 예: “${S} 20 ${Q} 매수”.`,
    );
  }
  if (!buy && a.unit === "quote") {
    return fail(
      `A sell rule is sized in ${S}, not in ${Q}. Say it as “sell 0.05 ${S} above 70”.`,
      `매도 규칙은 ${Q}가 아니라 ${S} 단위입니다. 예: “70 이상에서 0.05 ${S} 매도”.`,
    );
  }
  if (
    a.unit === "quote" &&
    a.quoteWord !== null &&
    !["usd", "dollar", "$"].includes(a.quoteWord) &&
    a.quoteWord !== Q.toLowerCase()
  ) {
    return fail(
      `This vault's quote token is ${Q}, not ${a.quoteWord.toUpperCase()}.`,
      `이 금고의 기준 토큰은 ${a.quoteWord.toUpperCase()}가 아니라 ${Q}입니다.`,
    );
  }
  const decimals = buy ? f.quoteDecimals : pool.assetDecimals;
  const unit = buy ? Q : S;
  const total = toUnits(a.value, decimals);
  if (total === null) {
    return fail(
      `${unit} has ${decimals} decimal places, so ${a.value} is too fine an amount.`,
      `${unit}는 소수점 ${decimals}자리까지라 ${a.value}는 너무 작은 단위입니다.`,
    );
  }
  if (total === 0n) return fail("The amount is zero, so there is nothing to do.", "수량이 0이라 할 일이 없습니다.");

  // the price limit: said, or a margin from today's pool price
  const notes: Bilingual[] = [];
  const now = pool.tick === null ? null : priceAtTick(pool.tick, pool.assetIsToken0);
  let limit = draft.price === null ? null : priceFromDecimal(draft.price, f.quoteDecimals, pool.assetDecimals);
  if (draft.price !== null && limit === null) {
    return fail(`I could not read ${draft.price} as a price.`, `${draft.price}를 가격으로 읽지 못했습니다.`);
  }
  if (limit === null) {
    const percent = draft.margin?.percent ?? DEFAULT_MARGIN_PERCENT;
    const worse = draft.margin?.worse ?? true;
    if (now === null) {
      return fail(
        `I could not read ${S}'s pool price just now, so I cannot set a limit from it. Give a price, or try again.`,
        `지금 ${S} 풀 가격을 읽지 못해 거기서 한도를 정할 수 없습니다. 가격을 말하거나 다시 시도해 주세요.`,
      );
    }
    // worse for the owner: a buy pays more, a sell takes less
    limit = movePrice(now, percent, buy === worse ? "up" : "down");
    if (limit === null) return fail(`${percent}% is not a margin I can use.`, `${percent}%는 쓸 수 없는 여유입니다.`);
    const today = priceText(now, f.quoteDecimals, pool.assetDecimals, "nearest");
    if (draft.margin === null) {
      notes.push(
        bi(
          `You gave no price limit, so I set one ${percent}% ${buy ? "above" : "below"} the pool's price now (${today} ${Q} per ${S}).`,
          `가격 한도가 없어서 현재 풀 가격(${S}당 ${today} ${Q})보다 ${percent}% ${buy ? "높게" : "낮게"} 정했습니다.`,
        ),
      );
    } else {
      const dir = worse ? (buy ? "above" : "below") : buy ? "below" : "above";
      const dirKo = worse ? (buy ? "높게" : "낮게") : buy ? "낮게" : "높게";
      notes.push(
        bi(
          `The limit is ${percent}% ${dir} the pool's price now (${today} ${Q} per ${S}).`,
          `한도는 현재 풀 가격(${S}당 ${today} ${Q})보다 ${percent}% ${dirKo} 정했습니다.`,
        ),
      );
    }
  }
  const limitTick = limitTickFor(limit, pool.assetIsToken0, draft.side);
  if (limitTick === null) {
    return fail(
      "That price is outside what the pool can hold a limit for.",
      "그 가격은 풀이 한도로 잡을 수 있는 범위를 벗어났습니다.",
    );
  }
  const held = priceAtTick(limitTick, pool.assetIsToken0);

  // the pieces and the end date
  let maxPerFill = total;
  let minInterval = 0;
  let validFor = draft.validSeconds ?? DEFAULT_VALID_SECONDS;
  if (draft.sliced && draft.planSeconds !== null) {
    const slices = draft.slices ?? defaultSlices(draft.planSeconds);
    if (slices < MIN_SLICES || slices > MAX_SLICES) {
      return fail(
        `A plan needs between ${MIN_SLICES} and ${MAX_SLICES} pieces.`,
        `계획은 ${MIN_SLICES}개에서 ${MAX_SLICES}개 사이로 나눠야 합니다.`,
      );
    }
    if (total < BigInt(slices)) {
      return fail(
        `${plainUnits(total, decimals)} ${unit} is too small to cut into ${slices} pieces.`,
        `${plainUnits(total, decimals)} ${unit}는 ${slices}개로 나누기에 너무 작습니다.`,
      );
    }
    minInterval = Math.floor(draft.planSeconds / slices);
    if (minInterval < 1) {
      return fail(
        `${durationText(draft.planSeconds).en} is too short for ${slices} pieces.`,
        `${durationText(draft.planSeconds).ko}은 ${slices}개로 나누기에 너무 짧습니다.`,
      );
    }
    maxPerFill = ceilDiv(total, BigInt(slices));
    validFor = draft.validSeconds ?? draft.planSeconds + PLAN_GRACE_SECONDS;
    const gap = durationText(minInterval);
    const per = `${plainUnits(maxPerFill, decimals)} ${unit}`;
    notes.push(
      bi(
        `Spread over ${durationText(draft.planSeconds).en} as ${slices} fills of at most ${per}, at least ${gap.en} apart. It stays valid ${durationText(validFor - draft.planSeconds).en} past the plan, so a fill waiting for the price still has its turn.`,
        `${durationText(draft.planSeconds).ko} 동안 ${slices}번, 1회 최대 ${per}, 간격 최소 ${gap.ko}로 나눕니다. 가격을 기다리는 체결이 있어도 계획이 끝난 뒤 ${durationText(validFor - draft.planSeconds).ko} 더 유효합니다.`,
      ),
    );
  }
  const rule: RuleTerms = {
    pool: pool.pool,
    buy,
    limitTick,
    total,
    maxPerFill,
    minInterval,
    expiry: BigInt(f.now + validFor),
    salt,
  };
  if (draft.validSeconds === null && !(draft.sliced && draft.planSeconds !== null)) {
    notes.push(
      bi(
        `You gave no end date, so it is valid for ${durationText(validFor).en}.`,
        `종료일이 없어서 ${durationText(validFor).ko} 동안 유효하게 했습니다.`,
      ),
    );
  }
  if (draft.price !== null) {
    const said = priceFromDecimal(draft.price, f.quoteDecimals, pool.assetDecimals);
    if (said !== null && comparePrice(said, held) !== 0) {
      const heldText = limitText(rule, pool, { symbol: Q, decimals: f.quoteDecimals });
      notes.push(
        bi(
          `You said ${draft.price}. Pool prices move in steps of 0.01%, so the limit is held to the nearest step in your favour: ${heldText} ${Q} per ${S}.`,
          `${draft.price}라고 하셨습니다. 풀 가격은 0.01% 단위로 움직이므로, 한도는 유리한 쪽의 가장 가까운 단계인 ${S}당 ${heldText} ${Q}로 잡았습니다.`,
        ),
      );
    }
  }
  const nowRow: Row | null =
    now === null
      ? null
      : {
          key: "now",
          label: bi("Pool price now", "현재 풀 가격"),
          value: (() => {
            const t = priceText(now, f.quoteDecimals, pool.assetDecimals, "nearest");
            return bi(`${t} ${Q} per ${S}`, `${S}당 ${t} ${Q}`);
          })(),
        };
  if (now !== null) {
    const inside = buy ? comparePrice(now, held) <= 0 : comparePrice(now, held) >= 0;
    notes.push(
      inside
        ? bi(
            "The pool's price is already inside your limit, so the agent can start filling as soon as it is kept.",
            "풀 가격이 이미 한도 안에 있어, 규칙이 보관되면 에이전트가 바로 체결을 시작할 수 있습니다.",
          )
        : bi(
            `The pool's price is outside your limit now, so nothing fills until it comes ${buy ? "down" : "up"} to it.`,
            `풀 가격이 지금은 한도 밖이라, ${buy ? "내려와" : "올라와"} 한도에 닿을 때까지 체결되지 않습니다.`,
          ),
    );
  }
  if (buy && maxPerFill > f.maxTradeQuote) {
    const cap = `${plainUnits(f.maxTradeQuote, f.quoteDecimals)} ${Q}`;
    notes.push(
      bi(
        `Your limits allow one trade at most ${cap}, so the agent fills this in pieces of at most ${cap}.`,
        `한도상 거래 한 번은 최대 ${cap}라서, 에이전트는 1회 최대 ${cap}씩 나눠 체결합니다.`,
      ),
    );
  }
  if (buy && f.entriesPaused) {
    notes.push(
      bi(
        "New buys are paused in this vault, so a buy waits until you resume them.",
        "이 금고는 신규 매수가 멈춰 있어, 재개할 때까지 매수는 기다립니다.",
      ),
    );
  }
  notes.push(
    bi(
      "Every limit in your mandate still applies to each fill. You can cancel this rule any time from Limits.",
      "각 체결에는 맨데이트의 모든 한도가 그대로 적용됩니다. 한도 화면에서 언제든 이 규칙을 취소할 수 있습니다.",
    ),
  );
  return {
    ok: true,
    rule,
    pool,
    described: describeRule(rule, pool, { symbol: Q, decimals: f.quoteDecimals }),
    now: nowRow,
    notes,
  };
}
