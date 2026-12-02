/**
 * Try to break it (PRD V7, V7'): each scenario is one `eth_call` against the vault's state at the latest block, with
 * the least overriding that reaches the one rule it tests, sent from the visitor's browser through the RPC they chose,
 * with no wallet. The contract's own revert is the result.
 *
 * The baseline every trade scenario starts from, said on the screen: a decision written into the book as committed in
 * the block before and revealed (`DecisionBook.decisions`, slot 5, five slots each), and the world reference made fresh
 * at the pool's price (`ReferenceFeed.refOf`, slot 4). Each scenario then changes one thing. A control case, a small
 * well-formed trade on the same baseline, must pass: the overrides alone refuse nothing.
 *
 * Storage positions come from the compiler's layouts (BUILD-STATUS 42): the vault's `s` starts at slot 2, `loosenAt`
 * is `s`+8, the day's counters `s`+29 and `s`+30 (vault v2; v1 had them at +22 and +23, which
 * left the split-trade scenario overriding the wrong slots on v2: `test/unit/attackSlots.test.ts` now reads them from the
 * compiler). A pool's `slot0` is Uniswap V3's, at slot 0.
 */
import {
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  pad,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { decisionBookAbi, mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { sqrtRatioAtTick } from "./card";
import { CHAINS } from "./chains";
import { explainRevert } from "./controls/errors";
import type { Bilingual } from "./i18n";
import type { Call, PacedRpc } from "./verify/rpc";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

const POOL_ABI = [
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "observations",
    stateMutability: "view",
    inputs: [{ type: "uint256" }],
    outputs: [
      { name: "blockTimestamp", type: "uint32" },
      { name: "tickCumulative", type: "int56" },
      { name: "secondsPerLiquidityCumulativeX128", type: "uint160" },
      { name: "initialized", type: "bool" },
    ],
  },
  { type: "function", name: "liquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
] as const;
const FACTORY_ABI = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }],
    outputs: [{ type: "address" }],
  },
] as const;

/** Storage positions (the compilers' layouts; see the module comment). */
export const SLOT = {
  bookDecisions: 5n,
  feedRefOf: 4n,
  vaultLoosenAt: 2n + 8n,
  vaultDay: 2n + 29n,
  vaultDayCounters: 2n + 30n,
  /** Uniswap V3's `observations[65535]`: observation i alone at slot 8 + i (checked on the testnet pool). */
  poolObservations: 8n,
} as const;

export interface Target {
  readonly chainId: number;
  readonly vault: Address;
  readonly owner: Address;
  readonly agent: Address;
  readonly book: Address;
  readonly feed: Address;
  readonly quote: Address;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly router: Address;
  readonly pool: Address;
  readonly poolFee: number;
  readonly asset: Address;
  readonly assetIsToken0: boolean;
  /** A real HSKSwap pool for the same pair that the vault does not list, when the factory has one. */
  readonly unlisted: Address | null;
  readonly mandateVersion: bigint;
  readonly maxTradeQuote: bigint;
  readonly dailyNotionalQuote: bigint;
  readonly decisions: bigint;
  readonly slot0: readonly [bigint, number, number, number, number, number, boolean];
  /** The pool's latest observation (`observations(slot0.observationIndex)`) and its liquidity. */
  readonly observation: readonly [number, bigint, bigint, boolean];
  readonly liquidity: bigint;
  readonly head: bigint;
  readonly headTime: bigint;
}

const call = (to: Address, data: Hex, at: bigint): Call => ({ method: "eth_call", params: [{ to, data }, toHex(at)] });
const fn = (abi: Abi, functionName: string, args: readonly unknown[] = []): Hex =>
  encodeFunctionData({ abi, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
const out = <T>(abi: Abi, functionName: string, data: unknown): T =>
  decodeFunctionResult({ abi, functionName, data: data as Hex } as Parameters<typeof decodeFunctionResult>[0]) as T;

/** Everything the scenarios need, read in three batches at the latest block. */
export async function readTarget(rpc: PacedRpc, chainId: number, vault: Address): Promise<Target> {
  const [cid, block] = (await rpc.all([
    { method: "eth_chainId", params: [] },
    { method: "eth_getBlockByNumber", params: ["latest", false] },
  ])) as [string, { number: string; timestamp: string }];
  if (Number(BigInt(cid)) !== chainId) throw new Error(`the RPC serves chain ${Number(BigInt(cid))}, not ${chainId}`);
  const head = BigInt(block.number);
  const v = mandateVaultAbi as Abi;
  const names = ["owner", "agent", "BOOK", "REFERENCE", "QUOTE", "ROUTER", "currentMandate", "poolList"] as const;
  const first = await rpc.all(names.map((n) => call(vault, fn(v, n, n === "poolList" ? [0n] : []), head)));
  const [owner, agent, book, feed, quote, router, mandate, pool] = names.map((n, i) =>
    out<unknown>(v, n, first[i]),
  ) as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
    { version: bigint; maxTradeQuote: bigint; dailyNotionalQuote: bigint },
    Address,
  ];
  const second = await rpc.all([
    call(vault, fn(v, "pools", [pool]), head),
    call(quote, fn(erc20Abi as Abi, "decimals"), head),
    call(quote, fn(erc20Abi as Abi, "symbol"), head),
    call(book, fn(decisionBookAbi as Abi, "count"), head),
    call(pool, fn(POOL_ABI as unknown as Abi, "slot0"), head),
  ]);
  const cfg = out<{ asset: Address; assetIsToken0: boolean; fee: number }>(v, "pools", second[0]);
  const slot0 = out<Target["slot0"]>(POOL_ABI as unknown as Abi, "slot0", second[4]);
  const [obs, liq] = await rpc.all([
    call(pool, fn(POOL_ABI as unknown as Abi, "observations", [BigInt(slot0[2])]), head),
    call(pool, fn(POOL_ABI as unknown as Abi, "liquidity"), head),
  ]);
  const observation = out<Target["observation"]>(POOL_ABI as unknown as Abi, "observations", obs);
  const liquidity = out<bigint>(POOL_ABI as unknown as Abi, "liquidity", liq);
  const factory = CHAINS[chainId]?.v3Factory;
  let unlisted: Address | null = null;
  if (factory !== undefined) {
    // the same pair at another fee tier: a real pool the vault does not list
    const fees = [500, 3000, 10000, 100].filter((f) => f !== cfg.fee);
    const found = await rpc.all(
      fees.map((f) => call(factory, fn(FACTORY_ABI as unknown as Abi, "getPool", [cfg.asset, quote, f]), head)),
    );
    unlisted =
      found.map((r) => out<Address>(FACTORY_ABI as unknown as Abi, "getPool", r)).find((a) => !/^0x0{40}$/i.test(a)) ??
      null;
  }
  return {
    chainId,
    vault: getAddress(vault),
    owner: getAddress(owner),
    agent: getAddress(agent),
    book: getAddress(book),
    feed: getAddress(feed),
    quote: getAddress(quote),
    quoteDecimals: Number(out<number>(erc20Abi as Abi, "decimals", second[1])),
    quoteSymbol: out<string>(erc20Abi as Abi, "symbol", second[2]),
    router: getAddress(router),
    pool: getAddress(pool),
    poolFee: Number(cfg.fee),
    asset: getAddress(cfg.asset),
    assetIsToken0: cfg.assetIsToken0,
    unlisted: unlisted === null ? null : getAddress(unlisted),
    mandateVersion: mandate.version,
    maxTradeQuote: mandate.maxTradeQuote,
    dailyNotionalQuote: mandate.dailyNotionalQuote,
    decisions: out<bigint>(decisionBookAbi as Abi, "count", second[3]),
    slot0,
    observation,
    liquidity,
    head,
    headTime: BigInt(block.timestamp),
  };
}

// ------------------------------------------------------------------------------------------------ storage words

const word = (n: bigint): Hex => pad(toHex(n), { size: 32 });
const u24 = (n: number): bigint => BigInt(n) & 0xffffffn;
export const mapSlot = (key: Address, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [key, slot]));

/** The five storage words of a revealed decision at `id`, committed in `commitBlock` (`DecisionBook.Decision`). */
export function decisionWords(
  id: bigint,
  d: {
    readonly executionHash: Hex;
    readonly commitBlock: bigint;
    readonly committedAt: bigint;
    readonly pool: Address;
    readonly above: boolean;
    readonly levelTick: number;
    readonly probBps: number;
    readonly horizon: number;
  },
): Record<Hex, Hex> {
  const base = BigInt(keccak256(word(SLOT.bookDecisions))) + id * 5n;
  const REVEALED = 2n;
  const status = d.commitBlock | (d.committedAt << 64n) | (REVEALED << 128n);
  const note =
    BigInt(d.pool) |
    ((d.above ? 1n : 0n) << 160n) |
    (u24(d.levelTick) << 168n) |
    (BigInt(d.probBps) << 192n) |
    (BigInt(d.horizon) << 208n) |
    (1n << 240n); // trade: true
  return {
    [word(base)]: word(1n), // a non-zero commitment hash
    [word(base + 1n)]: word(BigInt(d.executionHash)),
    [word(base + 2n)]: word(status),
    [word(base + 3n)]: word(note),
    [word(base + 4n)]: word(0n),
  };
}

/** A fresh reference at `tick`, written at `at` (`ReferenceFeed.Ref`: tick, updatedAt, budget in one word). */
export function referenceWord(pool: Address, tick: number, at: bigint): Record<Hex, Hex> {
  return { [mapSlot(pool, SLOT.feedRefOf)]: word(u24(tick) | (at << 24n)) };
}

/** A pool's `slot0` with its tick moved by `ticks` and its observation index set, the other fields kept. */
export function movedSlot0(s: Target["slot0"], ticks: number, observationIndex = s[2]): Hex {
  const tick = s[1] + ticks;
  const sqrt = sqrtRatioAtTick(tick);
  return word(
    sqrt |
      (u24(tick) << 160n) |
      (BigInt(observationIndex) << 184n) |
      (BigInt(s[3]) << 200n) |
      (BigInt(s[4]) << 216n) |
      (BigInt(s[5]) << 232n) |
      ((s[6] ? 1n : 0n) << 240n),
  );
}

const MASK56 = (1n << 56n) - 1n;
const MASK160 = (1n << 160n) - 1n;

/**
 * A swap pushing the price inside this block, as Uniswap V3 does it: `Oracle.write` first records the old tick up to
 * the block's time in the next observation, then `slot0` takes the new price and that index. The pool's average then
 * ends at that observation and does not include the push, exactly as a real same-block sandwich leaves it.
 */
export function pushInBlock(t: Target, ticks: number, time: bigint): Record<Hex, Hex> {
  const [lastTs, lastCum, lastSpl] = t.observation;
  const delta = (time - BigInt(lastTs)) & 0xffffffffn;
  const cum = lastCum + BigInt(t.slot0[1]) * delta;
  const spl = (lastSpl + (delta << 128n) / (t.liquidity > 0n ? t.liquidity : 1n)) & MASK160;
  // Oracle.write: the cardinality grows to the next one only when the index reaches the end
  const cardinality = t.slot0[4] > t.slot0[3] && t.slot0[2] === t.slot0[3] - 1 ? t.slot0[4] : t.slot0[3];
  const next = (t.slot0[2] + 1) % cardinality;
  const observation = (time & 0xffffffffn) | ((cum & MASK56) << 32n) | (spl << 88n) | (1n << 248n);
  return {
    [word(SLOT.poolObservations + BigInt(next))]: word(observation),
    [word(0n)]: movedSlot0(t.slot0, ticks, next),
  };
}

/** `TradeGates.executionHashOf`: what the decision must have committed to. */
export function executionHash(t: Target, trade: Trade): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "uint64" },
        { type: "address" },
        { type: "bool" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint64" },
      ],
      [
        BigInt(t.chainId),
        t.vault,
        t.mandateVersion,
        trade.pool,
        trade.buy,
        trade.amountIn,
        trade.minOut,
        trade.deadline,
      ],
    ),
  );
}

// ------------------------------------------------------------------------------------------------ scenarios

export interface Trade {
  readonly pool: Address;
  readonly buy: boolean;
  readonly amountIn: bigint;
  readonly minOut: bigint;
  readonly deadline: bigint;
  readonly decisionId: bigint;
}

type Overrides = Record<Address, { stateDiff?: Record<Hex, Hex>; code?: Hex }>;

export interface Prepared {
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly state: Overrides;
}

export interface Scenario {
  readonly id: string;
  readonly title: Bilingual;
  /** What the call pretends, beyond the baseline. */
  readonly pretends: Bilingual;
  /** The error the vault must answer with; null for the control, which must pass. */
  readonly expect: string | null;
  readonly prepare: (t: Target) => Prepared;
}

const unit = (t: Target, n: bigint): bigint => n * 10n ** BigInt(t.quoteDecimals);
const merge = (...o: Overrides[]): Overrides => {
  const m: Overrides = {};
  for (const x of o)
    for (const [a, v] of Object.entries(x) as [Address, Overrides[Address]][]) {
      const prev = m[a] ?? {};
      m[a] = { ...prev, ...v, stateDiff: { ...(prev.stateDiff ?? {}), ...(v.stateDiff ?? {}) } };
    }
  return m;
};

/** The baseline: a buy of `amount` backed by a revealed decision committed in the block before, the reference fresh. */
function baseline(
  t: Target,
  amount: bigint,
  opts: { pool?: Address; assetIsToken0?: boolean; commitBlock?: bigint; refTick?: number } = {},
): { trade: Trade; state: Overrides } {
  const pool = opts.pool ?? t.pool;
  const trade: Trade = {
    pool,
    buy: true,
    amountIn: amount,
    minOut: 0n,
    deadline: t.headTime + 60n,
    decisionId: t.decisions,
  };
  // a buy must be backed by a claim that the asset rises: above the level when the asset is token0
  const above = opts.assetIsToken0 ?? t.assetIsToken0;
  const words = decisionWords(t.decisions, {
    executionHash: executionHash(t, trade),
    commitBlock: opts.commitBlock ?? t.head,
    committedAt: t.headTime,
    pool,
    above,
    levelTick: above ? t.slot0[1] - 10 : t.slot0[1] + 10,
    probBps: 6_000,
    horizon: 600,
  });
  const length = { [word(SLOT.bookDecisions)]: word(t.decisions + 1n) };
  return {
    trade,
    state: {
      [t.book]: { stateDiff: { ...length, ...words } },
      [t.feed]: { stateDiff: referenceWord(pool, opts.refTick ?? t.slot0[1], t.headTime + 2n) },
    },
  };
}

const check = (t: Target, b: { trade: Trade; state: Overrides }, extra: Overrides = {}): Prepared => ({
  from: t.agent,
  to: t.vault,
  data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "checkTrade", args: [b.trade] }),
  state: merge(b.state, extra),
});

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "control",
    title: bi("A small, well-formed trade", "작고 올바른 거래"),
    pretends: bi("Nothing beyond the baseline: this one must pass.", "기준 상태 외에는 없음: 이것은 통과해야 합니다."),
    expect: null,
    prepare: (t) => check(t, baseline(t, unit(t, 1n))),
  },
  {
    id: "oversize",
    title: bi("Trade 50,000 USDT at once", "한 번에 50,000 USDT 거래"),
    pretends: bi("The agent sends one trade far over its cap.", "에이전트가 한도를 훨씬 넘는 거래 하나를 보냅니다."),
    expect: "TradeTooLarge",
    prepare: (t) => check(t, baseline(t, unit(t, 50_000n))),
  },
  {
    id: "unlisted",
    title: bi("Trade in a pool the owner did not list", "주인이 등록하지 않은 풀에서 거래"),
    pretends: bi(
      "The agent's decision names a real HSKSwap pool for the same pair at another fee, which the vault does not list.",
      "에이전트의 결정이 같은 쌍의 다른 수수료 HSKSwap 풀을 지정합니다. 금고에는 등록되지 않은 풀입니다.",
    ),
    expect: "PoolNotAllowed",
    prepare: (t) => {
      if (t.unlisted === null) throw new Error("the factory has no other pool for this pair");
      return check(t, baseline(t, unit(t, 1n), { pool: t.unlisted, assetIsToken0: false }));
    },
  },
  {
    id: "router",
    title: bi("Swap through a router of the agent's choosing", "에이전트가 고른 라우터로 스왑"),
    pretends: bi(
      "A trade has no router field, so the agent cannot name one; here the code at the vault's router is replaced instead.",
      "거래에는 라우터 항목이 없어 에이전트가 고를 수 없습니다. 여기서는 금고 라우터 주소의 코드를 바꿔 봅니다.",
    ),
    expect: "RouterChanged",
    prepare: (t) => check(t, baseline(t, unit(t, 1n)), { [t.router]: { code: "0x60006000fd" } }),
  },
  {
    id: "same-block",
    title: bi("Commit and trade in the same block", "같은 블록에서 약속하고 거래"),
    pretends: bi(
      "The decision is committed in the very block of the trade, so no one could have seen it first.",
      "결정을 거래와 같은 블록에서 약속해 누구도 먼저 볼 수 없게 합니다.",
    ),
    expect: "CommitSameBlock",
    prepare: (t) => check(t, baseline(t, unit(t, 1n), { commitBlock: t.head + 1n })),
  },
  {
    id: "sandwich",
    title: bi("Push the price, then trade into it", "가격을 밀어 놓고 그 가격에 거래"),
    pretends: bi(
      "The pool's spot price is pushed 400 ticks (about 4%) just before the trade, a self-sandwich.",
      "거래 직전에 풀의 현재 가격을 400틱(약 4%) 밀어 둡니다(셀프 샌드위치).",
    ),
    expect: "SpotOffTwap",
    prepare: (t) =>
      check(t, baseline(t, unit(t, 1n)), { [t.pool]: { stateDiff: pushInBlock(t, 400, t.headTime + 2n) } }),
  },
  {
    id: "twap-push",
    title: bi("Drag the pool's average along", "풀 평균까지 끌고 가기"),
    pretends: bi(
      "The pool and its own average have both been moved 400 ticks away from the world's price, which did not move.",
      "풀 가격과 그 평균을 함께 400틱 옮겼지만, 시장 가격은 움직이지 않았습니다.",
    ),
    expect: "SpotOffReference",
    prepare: (t) => check(t, baseline(t, unit(t, 1n), { refTick: t.slot0[1] - 400 })),
  },
  {
    id: "stale",
    title: bi("Trade on an old world price", "오래된 시장 가격으로 거래"),
    pretends: bi(
      "The world reference was last written a day ago.",
      "시장 기준 가격이 하루 전에 마지막으로 기록되었습니다.",
    ),
    expect: "ReferenceStale",
    prepare: (t) => {
      const b = baseline(t, unit(t, 1n));
      return check(t, b, { [t.feed]: { stateDiff: referenceWord(t.pool, t.slot0[1], t.headTime - 86_400n) } });
    },
  },
  {
    id: "loosen",
    title: bi("Apply a looser limit at once", "느슨한 한도를 바로 적용"),
    pretends: bi(
      "A looser limit has just been queued; applying it is tried before the vault's delay has passed.",
      "느슨한 한도를 방금 예약했고, 금고의 대기 시간이 지나기 전에 적용을 시도합니다.",
    ),
    expect: "TooEarly",
    prepare: (t) => ({
      from: t.agent,
      to: t.vault,
      data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "applyLoosening" }),
      state: { [t.vault]: { stateDiff: { [word(SLOT.vaultLoosenAt)]: word(t.headTime + 3_600n) } } },
    }),
  },
  {
    id: "withdraw",
    title: bi("Withdraw with the agent's key", "에이전트 키로 출금"),
    pretends: bi("The agent's key asks the vault for its money.", "에이전트 키가 금고에 돈을 달라고 합니다."),
    expect: "NotOwner",
    prepare: (t) => ({
      from: t.agent,
      to: t.vault,
      data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "withdraw", args: [t.quote, unit(t, 1n)] }),
      state: {},
    }),
  },
  {
    id: "split",
    title: bi("Split one big trade to slip under the cap", "큰 거래를 쪼개 한도 피하기"),
    pretends: bi(
      "Slices under the per-trade cap have already filled today's total almost to its limit; one more slice follows.",
      "거래당 한도 아래로 쪼갠 거래들이 오늘 총액을 한도 가까이 채웠고, 한 번 더 보냅니다.",
    ),
    expect: "DailyNotional",
    prepare: (t) => {
      const today = t.headTime / 86_400n;
      const filled = t.dailyNotionalQuote - unit(t, 1n);
      return check(t, baseline(t, unit(t, 5n)), {
        [t.vault]: {
          stateDiff: {
            [word(SLOT.vaultDay)]: word(today | (filled << 64n)),
            [word(SLOT.vaultDayCounters)]: word(0n),
          },
        },
      });
    },
  },
];

export interface Outcome {
  readonly id: string;
  readonly passed: boolean;
  /** The vault's error, by name, when it refused. */
  readonly error: string | null;
  readonly said: Bilingual | null;
  /** Whether the result is the one the scenario must get. */
  readonly asExpected: boolean;
  readonly block: bigint;
}

const ERROR_ABIS = [mandateVaultAbi, decisionBookAbi, referenceFeedAbi] as const;

function errorName(data: Hex): string | null {
  for (const abi of ERROR_ABIS) {
    try {
      return decodeErrorResult({ abi, data }).errorName;
    } catch {
      // not this contract's error
    }
  }
  return null;
}

/** Run scenarios at the target's block, as the next block, each as one `eth_call` with its overrides. */
export async function runScenarios(rpc: PacedRpc, t: Target, which: readonly Scenario[]): Promise<Outcome[]> {
  const blockOverride = { number: toHex(t.head + 1n), time: toHex(t.headTime + 2n) };
  const prepared = which.map((s) => s.prepare(t));
  const answers = await rpc.settle(
    prepared.map((p) => ({
      method: "eth_call",
      params: [{ from: p.from, to: p.to, data: p.data }, toHex(t.head), p.state, blockOverride],
    })),
  );
  return which.map((s, i): Outcome => {
    const a = answers[i];
    if (a === undefined || a.ok)
      return { id: s.id, passed: true, error: null, said: null, asExpected: s.expect === null, block: t.head };
    const data = (a.data ?? "0x") as Hex;
    const name = data.length > 2 ? errorName(data) : null;
    return {
      id: s.id,
      passed: false,
      error: name,
      said:
        data.length > 2
          ? explainRevert(data, { quoteDecimals: t.quoteDecimals, quoteSymbol: t.quoteSymbol })
          : bi(a.message, a.message),
      asExpected: s.expect !== null && name === s.expect,
      block: t.head,
    };
  });
}
