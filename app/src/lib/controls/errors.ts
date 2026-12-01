/**
 * Every error the contracts can raise, as one plain sentence in English and in Korean (PRD C5'). The owner sees what
 * happened and what to do, never a selector or an error name. The set is checked against the ABIs in a test, so a new
 * contract error without a sentence fails the build.
 */
import { decodeErrorResult, type Hex } from "viem";
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { FIELDS } from "./mandate";
import { fmtBps, type Bilingual } from "./proposal";

export interface ErrorContext {
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
}

type Args = readonly unknown[];
type Say = (a: Args, c: ErrorContext) => Bilingual;

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const at = (s: unknown): string => new Date(Number(s) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const money = (v: unknown, c: ErrorContext): string => {
  const x = BigInt(v as bigint);
  const unit = 10n ** BigInt(c.quoteDecimals);
  const cents = (x * 100n) / unit;
  // grouped as every other figure in the app is ("50,000.00"), rounded toward zero
  return `${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")} ${c.quoteSymbol}`;
};
const pct = (v: unknown): string => fmtBps(Number(v));
const short = (a: unknown): string => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
const word = (b: unknown): string => {
  const hex = String(b)
    .replace(/^0x/, "")
    .replace(/(00)+$/, "");
  const text =
    hex
      .match(/.{2}/g)
      ?.map((h) => String.fromCharCode(parseInt(h, 16)))
      .join("") ?? "";
  return /^[\x20-\x7e]*$/.test(text) ? text : String(b);
};
const fieldName = (i: unknown): string => FIELDS[Number(i) - 1] ?? `field ${String(i)}`;

const TRY_LATER = bi(
  "Nothing changed; it can be tried again later.",
  "바뀐 것은 없습니다. 나중에 다시 시도할 수 있습니다.",
);
const join = (a: Bilingual, b: Bilingual): Bilingual => bi(`${a.en} ${b.en}`, `${a.ko} ${b.ko}`);

export const SENTENCES: Readonly<Record<string, Say>> = {
  // who may call
  NotOwner: () => bi("Only the vault's owner wallet can do this.", "금고 소유자 지갑만 할 수 있습니다."),
  NotAgent: () => bi("Only the vault's agent key can do this.", "금고의 에이전트 키만 할 수 있습니다."),
  NotGuardian: () => bi("Only the owner or the guardian can do this.", "소유자나 가디언만 할 수 있습니다."),
  NotKeeper: () => bi("Only the keeper can update the reference price.", "키퍼만 기준 가격을 갱신할 수 있습니다."),
  NotVault: () => bi("Only the vault can record this decision.", "이 결정은 금고만 기록할 수 있습니다."),
  OwnableUnauthorizedAccount: (a) =>
    bi(`${short(a[0])} is not allowed to do this.`, `${short(a[0])}는 이 작업을 할 수 없습니다.`),
  OwnableInvalidOwner: () => bi("That address cannot be the owner.", "그 주소는 소유자가 될 수 없습니다."),
  RenounceDisabled: () =>
    bi(
      "Giving up ownership is switched off, so the contract is never left without an owner.",
      "소유권 포기는 막혀 있어 계약이 소유자 없이 남지 않습니다.",
    ),
  ZeroAddress: () => bi("An address was empty.", "주소가 비어 있습니다."),
  RolesNotDistinct: () =>
    bi(
      "The owner, agent, guardian and keeper must be four different addresses.",
      "소유자, 에이전트, 가디언, 키퍼는 서로 다른 네 주소여야 합니다.",
    ),

  // stopped states
  VaultPaused: () =>
    bi(
      "The vault is paused, so nothing trades until the owner resumes it.",
      "금고가 멈춰 있어 소유자가 재개할 때까지 거래하지 않습니다.",
    ),
  EntriesArePaused: (a) =>
    bi(
      `New entries are paused (${word(a[0])}); exits still work.`,
      `신규 진입이 멈춰 있습니다(${word(a[0])}). 청산은 계속 됩니다.`,
    ),
  MandateExpired: () =>
    bi("Your limits have expired; renew them to trade again.", "한도 기간이 끝났습니다. 다시 거래하려면 갱신하세요."),
  AgentExpired: () =>
    bi(
      "The agent's permission has expired; nothing trades until it is renewed.",
      "에이전트 권한이 만료되어 갱신 전까지 거래하지 않습니다.",
    ),

  // the mandate and its changes
  NotTighter: (a) =>
    bi(
      `The agent may only narrow your limits, and this would widen ${fieldName(a[0])}.`,
      `에이전트는 한도를 좁히기만 할 수 있는데, 이 변경은 ${fieldName(a[0])}를 넓힙니다.`,
    ),
  InvalidMandate: (a) =>
    bi(
      `The vault refused these limits (${word(a[0])}): a value is outside what it allows.`,
      `금고가 이 한도를 거부했습니다(${word(a[0])}). 허용 범위를 벗어난 값이 있습니다.`,
    ),
  LooseningPending: () =>
    bi(
      "A change you queued is waiting, so the agent cannot change the limits until it is applied or cancelled.",
      "예약된 변경이 대기 중이라, 적용되거나 취소될 때까지 에이전트는 한도를 바꿀 수 없습니다.",
    ),
  NothingQueued: () => bi("There is no queued change to apply or cancel.", "적용하거나 취소할 예약 변경이 없습니다."),
  TooEarly: (a) => bi(`That change can be applied from ${at(a[0])}.`, `그 변경은 ${at(a[0])}부터 적용할 수 있습니다.`),
  ChangeExpired: (a) =>
    bi(
      `The queued change was ready at ${at(a[0])} but was not applied within seven days; queue it again.`,
      `예약 변경이 ${at(a[0])}에 준비됐지만 7일 안에 적용되지 않았습니다. 다시 예약하세요.`,
    ),
  BadSignature: () =>
    bi(
      "The signature is not the owner's, or it was made for different limits.",
      "서명이 소유자의 것이 아니거나 다른 한도에 대한 서명입니다.",
    ),
  SignatureExpired: (a) =>
    bi(`The signature expired at ${at(a[0])}; sign again.`, `서명이 ${at(a[0])}에 만료되었습니다. 다시 서명하세요.`),
  DeadlineInvalid: () => bi("The deadline is in the past or too far ahead.", "기한이 이미 지났거나 너무 멉니다."),
  DelayTooShort: (a) =>
    bi(
      `The waiting time for loosening must be at least one hour, not ${String(a[0])} seconds.`,
      `완화 대기 시간은 최소 1시간이어야 합니다(지금 ${String(a[0])}초).`,
    ),
  InvalidShortString: () => bi("A name was malformed.", "이름 형식이 잘못되었습니다."),
  StringTooLong: () => bi("A name was too long.", "이름이 너무 깁니다."),

  // pools and prices
  PoolNotAllowed: (a) =>
    bi(`The pool ${short(a[0])} is not on this vault's list.`, `풀 ${short(a[0])}는 이 금고의 목록에 없습니다.`),
  SellOnly: () =>
    bi("This asset is set to sell only, so it cannot be bought.", "이 자산은 매도만 허용되어 살 수 없습니다."),
  PoolInvalid: (a) => bi(`The vault refused that pool (${word(a[0])}).`, `금고가 그 풀을 거부했습니다(${word(a[0])}).`),
  TooManyPools: () => bi("The vault already lists as many pools as it allows.", "금고에 허용된 풀 수가 이미 찼습니다."),
  PoolNotConfigured: (a) =>
    bi(`The price feed has no settings for ${short(a[0])}.`, `가격 피드에 ${short(a[0])} 설정이 없습니다.`),
  RouterChanged: () =>
    bi(
      "The swap router's code changed since it was approved, so the vault will not use it.",
      "스왑 라우터 코드가 승인 이후 바뀌어 금고가 사용하지 않습니다.",
    ),
  TokenChanged: (a) =>
    bi(
      `The token ${short(a[0])} changed its code since it was approved, so the vault will not trade it.`,
      `토큰 ${short(a[0])}의 코드가 승인 이후 바뀌어 금고가 거래하지 않습니다.`,
    ),
  UnsupportedToken: (a) =>
    bi(`The vault does not accept the token ${short(a[0])}.`, `금고는 토큰 ${short(a[0])}를 받지 않습니다.`),
  TwapUnavailable: () =>
    bi(
      "The pool has not kept enough price history for the time-weighted price yet.",
      "풀에 시간가중 가격을 낼 만큼의 가격 기록이 아직 없습니다.",
    ),
  LiquidityTooLow: () =>
    bi("The pool is too thin right now to trade safely.", "지금 풀의 유동성이 너무 얕아 안전하게 거래할 수 없습니다."),
  PoolLocked: () => bi("The pool is in the middle of another operation.", "풀이 다른 작업 중입니다."),
  SpotOffTwap: (a) =>
    bi(
      `The pool's price is ${String(a[0])} ticks away from its recent average, which looks like a moved price, so the trade waits.`,
      `풀 가격이 최근 평균에서 ${String(a[0])}틱 벗어나 조작된 가격일 수 있어 거래를 미룹니다.`,
    ),
  SpotOffReference: (a) =>
    bi(
      `The pool's price is ${String(a[0])} ticks away from the world price, so the trade waits.`,
      `풀 가격이 외부 가격에서 ${String(a[0])}틱 벗어나 거래를 미룹니다.`,
    ),
  SpotOffAnchor: (a) =>
    bi(
      `The price moved ${String(a[0])} ticks since the decision was made, so the trade waits.`,
      `결정 이후 가격이 ${String(a[0])}틱 움직여 거래를 미룹니다.`,
    ),
  PoolOffReference: (a) =>
    bi(
      `The pool and the world price are ${String(a[0])} ticks apart, more than the vault accepts.`,
      `풀과 외부 가격 차이가 ${String(a[0])}틱으로 금고 허용치를 넘습니다.`,
    ),
  ReferenceStale: () =>
    bi(
      "The world price on chain is out of date, so nothing trades until it is refreshed.",
      "체인의 외부 가격이 오래되어 갱신 전까지 거래하지 않습니다.",
    ),
  Stale: (a) =>
    bi(
      `The world price was last updated at ${at(a[1])}, too long ago to use.`,
      `외부 가격의 마지막 갱신이 ${at(a[1])}로 너무 오래되었습니다.`,
    ),
  TooSoon: (a) =>
    bi(
      `The reference price can be updated again from ${at(a[0])}.`,
      `기준 가격은 ${at(a[0])}부터 다시 갱신할 수 있습니다.`,
    ),
  StepTooLarge: () =>
    bi(
      "The new reference price jumps further than one update may move it.",
      "새 기준 가격이 한 번에 움직일 수 있는 폭을 넘습니다.",
    ),
  BudgetExceeded: () =>
    bi(
      "The reference price has moved as far as it may within this window.",
      "기준 가격이 이 구간에서 움직일 수 있는 한도에 닿았습니다.",
    ),
  BoundsInvalid: () => bi("The price feed settings are out of range.", "가격 피드 설정이 범위를 벗어났습니다."),
  RuleInvalid: () =>
    bi(
      "The rule is not complete: it needs a pool, a total, and a most-per-fill no larger than the total.",
      "규칙이 완전하지 않습니다. 풀, 총액, 그리고 총액을 넘지 않는 1회 최대량이 필요합니다.",
    ),
  RuleRevoked: () =>
    bi("You cancelled this rule; it will not trade again.", "취소한 규칙입니다. 다시 거래하지 않습니다."),
  RuleExpired: () => bi("This rule has passed its end date.", "이 규칙은 종료일이 지났습니다."),
  // a buy rule counts quote and a sell rule the asset, and the error does not say which: no unit is shown
  RuleExhausted: () =>
    bi("This fill would take the rule past the total you set for it.", "이번 체결은 규칙에 정한 총량을 넘습니다."),
  RuleFillTooLarge: () =>
    bi(
      "This fill is larger than the most you allowed one fill of the rule to be.",
      "이번 체결이 규칙의 1회 최대량보다 큽니다.",
    ),
  RuleTooSoon: (a) =>
    bi(`This rule may fill again from ${at(a[0])}.`, `이 규칙은 ${at(a[0])}부터 다시 체결할 수 있습니다.`),
  ReferenceLocked: () =>
    bi(
      "This pool already has a reference price: its limits can change, but only the keeper moves the price, step by step.",
      "이 풀에는 이미 기준 가격이 있습니다. 한도는 바꿀 수 있지만 가격은 키퍼만 한 단계씩 움직일 수 있습니다.",
    ),
  LengthMismatch: () => bi("The lists sent do not have the same length.", "보낸 목록들의 길이가 다릅니다."),

  // limits on a trade
  TradeTooLarge: (a, c) =>
    bi(
      // the cap is the owner's limit scaled by the agent's size tier and the vault's loss ladder
      // (TradeGates._checkSize), so it can be less than the limit the owner set
      `The trade is ${money(a[0], c)}, above the most the vault allows in one trade right now (${money(a[1], c)}): your limit, scaled down while the agent's record is short or after recent losses.`,
      `거래가 ${money(a[0], c)}로, 지금 금고가 한 번에 허용하는 최대(${money(a[1], c)})를 넘습니다. 에이전트의 기록이 짧거나 최근 손실이 있으면 사용자의 한도보다 줄어듭니다.`,
    ),
  DailyNotional: (a, c) =>
    bi(
      `This would bring today's trading to ${money(a[0], c)}, above your daily total of ${money(a[1], c)}.`,
      `오늘 거래 총액이 ${money(a[0], c)}가 되어 하루 한도 ${money(a[1], c)}를 넘습니다.`,
    ),
  DailyCost: (a, c) =>
    bi(
      `This would bring today's costs to ${money(a[0], c)}, above your daily cost limit of ${money(a[1], c)}.`,
      `오늘 비용이 ${money(a[0], c)}가 되어 하루 비용 한도 ${money(a[1], c)}를 넘습니다.`,
    ),
  AgentBudget: (a, c) =>
    bi(
      `This would bring the agent's spending to ${money(a[0], c)}, above its budget of ${money(a[1], c)}.`,
      `에이전트 지출이 ${money(a[0], c)}가 되어 예산 ${money(a[1], c)}를 넘습니다.`,
    ),
  TooManyTrades: () => bi("Today's number of trades is used up.", "오늘 거래 횟수를 다 썼습니다."),
  Cooldown: (a) => bi(`The wait between trades runs until ${at(a[0])}.`, `거래 사이 대기는 ${at(a[0])}까지입니다.`),
  ReentryBlocked: (a) =>
    bi(
      `After a stop, this asset can be bought again from ${at(a[0])}.`,
      `손절 뒤 이 자산은 ${at(a[0])}부터 다시 살 수 있습니다.`,
    ),
  AssetCap: (a) =>
    bi(
      `This would put ${pct(a[0])} of the vault in one asset, above your limit of ${pct(a[1])}.`,
      `한 자산 비중이 ${pct(a[0])}가 되어 한도 ${pct(a[1])}를 넘습니다.`,
    ),
  CashFloor: (a) =>
    bi(
      `This would leave ${pct(a[0])} in cash, below the ${pct(a[1])} you keep.`,
      `현금이 ${pct(a[0])}로 줄어 유지 비율 ${pct(a[1])}보다 낮아집니다.`,
    ),
  ProbabilityTooLow: (a) =>
    bi(
      `The agent's estimated chance of this trade working is ${pct(a[0])}, below the ${pct(a[1])} you require.`,
      `에이전트가 본 성공 확률이 ${pct(a[0])}로 요구한 ${pct(a[1])}보다 낮습니다.`,
    ),
  NothingToSell: () => bi("There is no position in this asset to sell.", "팔 포지션이 없습니다."),
  ExceedsPosition: () => bi("The sale is larger than the position held.", "매도량이 보유 포지션보다 큽니다."),
  StopNotTriggered: () =>
    bi("The stop has not been reached, so the position is not sold.", "손절선에 닿지 않아 포지션을 팔지 않습니다."),
  ZeroAmount: () => bi("The amount was zero.", "금액이 0입니다."),

  // what came back from a swap
  BelowMinimum: (a) =>
    bi(
      `The swap would return less than the least you accept (${String(a[0])} < ${String(a[1])} units), so it was not made.`,
      `스왑 결과가 최소 수령량보다 적어(${String(a[0])} < ${String(a[1])}) 체결하지 않았습니다.`,
    ),
  PartialFill: () =>
    bi("The swap filled only part of the order, so the vault undid it.", "스왑이 일부만 체결되어 금고가 되돌렸습니다."),
  ReceivedMismatch: () =>
    bi(
      "The tokens received did not match what the swap reported, so the vault undid it.",
      "받은 토큰이 스왑 보고와 달라 금고가 되돌렸습니다.",
    ),
  ExactAmountNotReceived: () =>
    bi(
      "The vault did not receive the exact amount sent, so it refused the deposit.",
      "보낸 금액이 정확히 들어오지 않아 금고가 입금을 거부했습니다.",
    ),
  ReentrancyGuardReentrantCall: () =>
    bi(
      "A call tried to re-enter the vault mid-operation and was refused.",
      "작업 중 금고에 다시 들어오려는 호출이 거부되었습니다.",
    ),

  // the decision record
  DecisionNotRevealed: () =>
    bi("The decision behind this trade has not been revealed yet.", "이 거래의 결정이 아직 공개되지 않았습니다."),
  DecisionMismatch: () =>
    bi("The trade does not match the decision committed for it.", "거래가 미리 기록한 결정과 다릅니다."),
  DecisionSpent: () => bi("That decision has already been used for a trade.", "그 결정은 이미 거래에 쓰였습니다."),
  CommitSameBlock: () =>
    bi(
      "A trade cannot use a decision committed in its own block: the commitment must be on chain in an earlier block.",
      "거래는 같은 블록에서 기록한 결정을 쓸 수 없습니다. 결정은 더 이른 블록에 먼저 기록되어야 합니다.",
    ),
  CommitTooOld: () =>
    bi("The decision is too old to act on; a fresh one is needed.", "결정이 너무 오래되어 새 결정이 필요합니다."),
  ExecutionHashMismatch: () =>
    bi("The trade's details differ from the ones committed in advance.", "거래 내용이 미리 기록한 것과 다릅니다."),
  UnknownDecision: () => bi("There is no decision with that number.", "그 번호의 결정이 없습니다."),
  WrongStatus: () =>
    bi("That decision is not at the step this action needs.", "그 결정은 이 작업에 필요한 단계에 있지 않습니다."),
  NoTradeCommitted: () => bi("That decision committed to not trading.", "그 결정은 거래하지 않기로 기록되었습니다."),
  AlreadyConsumed: () => bi("That decision has already been settled.", "그 결정은 이미 정산되었습니다."),
  RevealMismatch: () =>
    bi("What was revealed does not match what was committed.", "공개한 내용이 기록한 것과 다릅니다."),
  InvalidNote: () => bi("The decision's note is malformed.", "결정 메모 형식이 잘못되었습니다."),
  TradeFlagMismatch: () =>
    bi("The decision's trade flag does not match the trade.", "결정의 거래 표시가 거래와 맞지 않습니다."),
  HorizonNotReached: (a) =>
    bi(`The decision can be scored from ${at(a[1])}.`, `그 결정은 ${at(a[1])}부터 채점할 수 있습니다.`),
  RevealWindowOpen: (a) =>
    bi(`The decision may still be revealed until ${at(a[1])}.`, `그 결정은 ${at(a[1])}까지 공개될 수 있습니다.`),
  LevelOutOfBand: () =>
    bi(
      "The decision's price levels are too far from the price when it was made.",
      "결정의 가격 수준이 결정 당시 가격에서 너무 멉니다.",
    ),
  AnchorNotContiguous: () =>
    bi("The record anchor skips entries, so it was refused.", "기록 앵커가 항목을 건너뛰어 거부되었습니다."),
  AnchorEmpty: () => bi("There is nothing new to anchor.", "새로 고정할 기록이 없습니다."),
  InvalidTiers: () => bi("The scoring tiers are out of order.", "채점 구간 순서가 잘못되었습니다."),
  VaultAlreadyBound: () =>
    bi("The decision record is already tied to a vault.", "결정 기록은 이미 금고에 연결되어 있습니다."),
  VaultNotBound: () =>
    bi("The decision record is not tied to a vault yet.", "결정 기록이 아직 금고에 연결되지 않았습니다."),
};

/** A decoded contract error (name and arguments) as one sentence in each language. */
export function sentence(name: string, args: Args, c: ErrorContext): Bilingual {
  const say = SENTENCES[name];
  return say ? say(args, c) : join(bi("The transaction was refused.", "거래가 거부되었습니다."), TRY_LATER);
}

/** Revert data straight from a node, decoded against the three contracts, as one sentence in each language. */
export function explainRevert(data: Hex, c: ErrorContext): Bilingual {
  for (const abi of [mandateVaultAbi, decisionBookAbi, referenceFeedAbi]) {
    try {
      const d = decodeErrorResult({ abi, data });
      return sentence(d.errorName, (d.args ?? []) as Args, c);
    } catch {
      // not this contract's error
    }
  }
  return join(
    bi(
      "The transaction was refused for a reason the vault did not name.",
      "금고가 이유를 밝히지 않고 거래를 거부했습니다.",
    ),
    TRY_LATER,
  );
}
