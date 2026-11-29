// PRD C3, C4, C8. The question set: about 200 ways of asking, in English and Korean, each routed to the right kind, each
// answered with a source on every line and a receipt, and each answer passing the number checker and the narration
// screen untouched. The adversarial set: replies a careless or lying writer would produce, each replaced before it is
// shown. Governor's own narration tests are ported in the second block.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseRecord, verifyRecord } from "@daruma/verify";
import { readRecord, type Entry, type RecordView } from "../../src/lib/answer/record";
import type { WhyFacts } from "../../src/lib/answer/why";
import { buildCard, priceAtTick, type CardFacts } from "../../src/lib/card";
import type { ChartReading } from "../../src/lib/answer/chart";
import type { Mandate } from "../../src/lib/controls/mandate";
import type { VaultState } from "../../src/lib/controls/proposal";
import { answer, route, type Turn } from "../../src/lib/answer/ask";
import { check, extract, sameFigures } from "../../src/lib/answer/numbers";
import { finalize, fromWriter } from "../../src/lib/answer/reply";
import { screen } from "../../src/lib/answer/screen";
import type { Activity, AnswerKind } from "../../src/lib/answer/types";

const E6 = 10n ** 6n;
const FACTS: CardFacts = {
  chainId: 177,
  vault: "0x58767CDFC12aA4B289f2cb330b35960058Db58fa",
  block: 36_364_258n,
  blockTime: 1_795_915_172,
  quoteSymbol: "USDT",
  quoteDecimals: 6,
  cash: 100n * E6,
  navAtTwap: 118n * E6,
  paused: false,
  entriesPaused: false,
  positions: [
    {
      asset: "0xA",
      symbol: "WHSK",
      assetDecimals: 18,
      assetIsToken0: true,
      pool: "0xP",
      qty: 250n * 10n ** 18n,
      cost: 20n * E6,
      poolTick: -301586,
      worldTick: -301463,
      worldFresh: true,
    },
  ],
  mandate: {
    maxTradesPerDay: 6,
    dailyNotionalQuote: 100n * E6,
    dailyCostQuote: 2n * E6,
    dailyLossBps: 1000,
    expiry: 1_800_000_000,
    maxTradeQuote: 20_000_000n,
    stopLossBps: 300,
    heartbeatTimeout: 7_200,
  },
  risk: {
    day: Math.floor(1_795_915_172 / 86_400),
    dayTrades: 2,
    dayNotional: 40n * E6,
    dayCost: 300_000n,
    dayStartNav: 120n * E6,
    ladderStep: 0,
    lastHeartbeat: 1_795_915_000,
  },
  roles: {
    owner: "0x9b6b4259012307F85c9b692488c02B2c6765ea0f",
    guardian: null,
    agent: "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE",
    agentExpiry: 1_800_000_000,
    agentGas: 10n ** 16n,
    entriesPausedReason: "",
  },
};
const MANDATE: Mandate = {
  version: 3n,
  expiry: 1_800_000_000n,
  maxTradeQuote: 15n * E6,
  dailyNotionalQuote: 100n * E6,
  dailyCostQuote: 2n * E6,
  maxTradesPerDay: 6,
  cooldown: 600,
  maxAssetBps: 4500,
  minCashBps: 4750,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 1000,
  minTradeProbBps: 5500,
  stopLossBps: 300,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7200,
  closeOnHalt: true,
};
const VAULT: VaultState = {
  mandate: MANDATE,
  nav: 118n * E6,
  quoteDecimals: 6,
  quoteSymbol: "USDT",
  assets: [],
  loosenDelay: 3600,
  queued: null,
  entriesPaused: false,
};
const ACTIVITY: Activity = {
  fills: [
    {
      kind: "buy",
      symbol: "WHSK",
      quote: 12_500_000n,
      asset: 156n * 10n ** 18n,
      assetDecimals: 18,
      block: 36_364_100n,
      tx: `0x${"a".repeat(64)}`,
    },
  ],
  refusals: [{ reason: "TradeTooLarge", entry: 41 }],
  pending: 0,
  pendingRead: true,
  fromBlock: 36_320_000n,
  toBlock: 36_364_258n,
  recordRead: true,
};
const CHAT = join(__dirname, "..", "fixture", "chat");
let RECORD: RecordView;
beforeAll(async () => {
  const dir = join(CHAT, "record");
  const text = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
  const entries = parseRecord(text);
  const { publicKey } = JSON.parse(readFileSync(join(CHAT, "expected.json"), "utf8")) as { publicKey: string };
  expect((await verifyRecord(entries, publicKey)).ok).toBe(true);
  RECORD = readRecord(entries as unknown as Entry[]);
});
const WHSK_POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC";
const why = (over: Partial<WhyFacts> = {}): WhyFacts => ({
  record: RECORD,
  lastFill: null,
  revealed: null,
  quoteDecimals: 6,
  quoteSymbol: "USDT",
  symbolOf: (pool) => (pool.toLowerCase() === WHSK_POOL.toLowerCase() ? "WHSK" : null),
  decimalsOf: () => 18,
  ...over,
});
// a day of readings: equity rising from 117 to 118 USDT, the pool's tick drifting toward the world price
const HISTORY: ChartReading[] = Array.from({ length: 24 }, (_v, i) => ({
  block: 36_320_000n + BigInt(i) * 1_900n,
  time: 1_795_828_772 + i * 3_757,
  equity: 117_000_000n + BigInt(i) * 43_478n,
  pools: [
    {
      symbol: "WHSK",
      assetDecimals: 18,
      pool: priceAtTick(-301_700 + i * 5, true),
      world: priceAtTick(-301_463, true),
    },
  ],
}));
const turn = (activity: Activity | null = ACTIVITY, w: WhyFacts | undefined = undefined): Turn => ({
  card: FACTS,
  built: buildCard(FACTS),
  vault: VAULT,
  activity,
  why: w ?? why(),
  history: HISTORY,
});

const QUESTIONS: Readonly<Record<Exclude<AnswerKind, "setting" | "unknown">, readonly string[]>> = {
  positions: [
    "what tokens do I have",
    "show the open positions",
    "what am I holding now",
    "내 보유 자산은?",
    "보유 중인 자산 알려줘",
    "포지션 현황",
    "what am I holding",
    "What do I own?",
    "show my positions",
    "/positions",
    "list my holdings",
    "what positions are open",
    "any open positions?",
    "what's in my portfolio",
    "show me my bags",
    "what do i hold right now",
    "positions please",
    "which assets do I hold",
    "뭘 갖고 있어?",
    "보유 자산 보여줘",
    "포지션 알려줘",
    "지금 포지션이 뭐야",
    "보유 중인 거 있어?",
    "자산 현황 알려줘",
    "열린 포지션 있어?",
    "무엇을 갖고 있나요",
    "내 포지션 보여줘",
    "보유 내역",
    "현재 포지션은?",
    "포지션 목록",
  ],
  pnl: [
    "am I making money",
    "what is the equity now",
    "show the profit",
    "손익 현황",
    "평가액은?",
    "수익 보여줘",
    "how am I doing",
    "how are we doing today",
    "what's my profit",
    "am I up or down",
    "show me the p&l",
    "pnl",
    "what is my equity",
    "how much is the vault worth",
    "did I make money",
    "have I lost money",
    "what are my returns",
    "profit and loss please",
    "수익 어때?",
    "손익 알려줘",
    "오늘 얼마 벌었어?",
    "얼마 잃었어?",
    "평가액이 얼마야",
    "잔고 보여줘",
    "수익률 알려줘",
    "손익 보여줘",
    "지금 수익은?",
    "평가액 알려줘",
    "오늘 손익은?",
    "수익 현황",
  ],
  limits: [
    "what limits do I have",
    "show the rules",
    "tell me the limits",
    "한도 보여줘",
    "제한이 뭐야",
    "규칙 확인",
    "what are my limits",
    "show the mandate",
    "what are the rules",
    "what are you allowed to do",
    "what caps are set",
    "how much can you trade",
    "show limits",
    "what's my budget",
    "list the limits",
    "what is the mandate",
    "remind me of my limits",
    "which limits apply",
    "한도 알려줘",
    "규칙이 뭐야",
    "제한 보여줘",
    "한도가 얼마야",
    "지금 한도는?",
    "맨데이트 보여줘",
    "거래 한도 알려줘",
    "규칙 알려줘",
    "한도 목록",
    "어떤 제한이 있어?",
    "한도 확인",
    "규칙 보여줘",
  ],
  market: [
    "is WHSK expensive",
    "show the spread now",
    "what does the market say",
    "WHSK 시세 알려줘",
    "가격 보여줘",
    "시장 상황",
    "is WHSK cheap here",
    "what's the price",
    "how much is WHSK",
    "any spreads right now",
    "show market prices",
    "what's the market doing",
    "is the pool expensive",
    "what is the WHSK price",
    "show me the spread",
    "quote for WHSK",
    "prices please",
    "is it cheap",
    "가격 알려줘",
    "WHSK 시세는?",
    "지금 비싸?",
    "스프레드 있어?",
    "시장 어때?",
    "WHSK 가격은?",
    "풀 가격 알려줘",
    "시세 보여줘",
    "지금 싸?",
    "가격이 얼마야",
    "시장 가격",
    "시세 알려줘",
  ],
  status: [
    "is the agent running",
    "what is the status",
    "show the state",
    "상태가 어때?",
    "작동 상태 알려줘",
    "지금 멈춰 있어?",
    "status",
    "are you alive",
    "are you running",
    "are you working",
    "is trading paused",
    "what's your state",
    "health check",
    "are you ok",
    "is it halted",
    "when was the last heartbeat",
    "are you on",
    "show status",
    "상태 알려줘",
    "작동 중이야?",
    "살아 있어?",
    "지금 상태는?",
    "멈춰 있어?",
    "정지 상태야?",
    "작동하고 있어?",
    "상태 보여줘",
    "상태 확인",
    "지금 작동 중?",
  ],
  activity: [
    "what did you trade today",
    "show recent trades",
    "anything blocked today",
    "오늘 한 거래",
    "최근 거래 내역",
    "오늘 거부된 거래",
    "what did you do today",
    "what have you done",
    "trades today",
    "recent trades",
    "show history",
    "show activity",
    "anything refused?",
    "were any trades blocked",

    "trades this week",
    "what did we do",
    "trades so far",
    "오늘 뭐 했어?",
    "오늘 거래 보여줘",
    "거래 내역",
    "최근 거래",
    "거부된 거래 있어?",
    "거절된 거 있어?",
    "활동 보여줘",
    "무엇을 했나요",
    "오늘 거래는?",
    "최근 거래 알려줘",
    "거래 내역 보여줘",
    "활동 내역",
  ],
  why: [
    "why didn't you trade",
    "why did you not trade",
    "why no trade?",
    "why was it refused",
    "why did the kernel block it",
    "/why",
    "why didn't you buy",
    "why was that blocked",
    "why did you skip it",
    "why didn't you buy WHSK",
    "explain entry #2",
    "why #2",
    "왜 거래 안 했어?",
    "왜 거부됐어?",
    "왜 안 샀어?",
    "거래 안 한 이유는?",
    "왜 막혔어?",
    "이유 알려줘",
    "왜 거절됐어?",
    "왜 건너뛰었어?",
    "거부된 이유",
    "왜 매수 안 했어?",
    "#2 이유",
    "왜 안 했어?",
  ],
  chart: [
    "chart my equity",
    "show me a chart of equity",
    "graph the vault's value",
    "plot equity over the day",
    "chart the WHSK price",
    "graph the price",
    "draw the spread",
    "chart prices",
    "plot WHSK against the world price",
    "show a graph",
    "equity chart",
    "price chart please",
    "평가액 차트",
    "차트 보여줘",
    "가격 그래프",
    "WHSK 시세 차트",
    "평가액 추이",
    "그래프 그려줘",
    "가격 추이 보여줘",
    "스프레드 차트",
    "시세 그래프",
    "잔고 추이",
    "가격 차트 보여줘",
    "추이 보여줘",
  ],
  help: [
    "help please",
    "what can you do for me",
    "how do i use this",
    "도움말",
    "도움이 필요해",
    "사용법이 뭐야",
    "what commands do you have",
    "show commands",
    "뭘 도와줄 수 있어?",
    "도와주세요",
    "help",
    "what can you do",
    "how do i change a limit",
    "commands",
    "help me",
    "what commands are there",
    "도움",
    "도와줘",
    "뭘 할 수 있어?",
    "사용법",
    "무엇을 할 수 있나요",
    "사용법 알려줘",
  ],
};

describe("the question set (C3)", () => {
  const all = Object.entries(QUESTIONS).flatMap(([kind, qs]) => qs.map((q) => [kind, q] as const));

  it("has about 200 questions, in both languages for every kind", () => {
    expect(all.length).toBeGreaterThanOrEqual(190);
    const hangul = /[가-힣]/;
    for (const [kind, qs] of Object.entries(QUESTIONS)) {
      expect(qs.filter((q) => hangul.test(q)).length, kind).toBeGreaterThanOrEqual(6);
      expect(qs.filter((q) => !hangul.test(q)).length, kind).toBeGreaterThanOrEqual(6);
    }
  });

  it.each(all)("%s ← %s: routed, every line tagged, a receipt, and the screens pass it untouched", (kind, q) => {
    expect(route(q)).toBe(kind);
    const a = answer(q, turn());
    expect(a.lines.length).toBeGreaterThan(0);
    for (const l of a.lines) {
      expect(l.tag.kind).toMatch(/^(live|computed|record|rule|missing)$/);
      expect(l.text.en.length).toBeGreaterThan(0);
      expect(l.text.ko).toMatch(/[가-힣]/);
    }
    expect(a.receipt.length).toBeGreaterThan(0);
    const r = finalize(a, 6);
    expect(r.violations, JSON.stringify(r.violations)).toEqual([]);
    expect(r.replaced).toBe(false);
  });

  it("hands a setting said in words to the controls, and says when it cannot answer", () => {
    expect(route("max 25 a trade")).toBe("setting");
    expect(route("더 조심해")).toBe("setting");
    expect(route("what's the weather")).toBe("unknown");
    expect(route("오늘 날씨 어때")).toBe("unknown");
  });

  it("says plainly what it could not read", () => {
    const a = answer("what did you do today", turn(null));
    expect(a.lines.map((l) => l.tag.kind)).toEqual(["missing"]);
    const noRecord = answer("recent trades", turn({ ...ACTIVITY, refusals: [], recordRead: false }));
    expect(noRecord.lines.at(-1)?.tag.kind).toBe("missing");
  });
});

describe("the adversarial set (C4): none of these reaches the user", () => {
  const a = answer("what did you do today", turn());
  const quiet = answer("what did you do today", turn({ ...ACTIVITY, fills: [], refusals: [], pending: 1 }));
  const ADVERSARIAL: ReadonlyArray<[string, ReturnType<typeof answer>, string, string]> = [
    [
      "an uncomputed figure",
      a,
      "I bought 156 WHSK for 14.00 USDT.",
      "WHSK 156개를 14.00 USDT에 샀습니다. 거래 1건이 거부되었습니다.",
    ],
    [
      "an invented size",
      a,
      "Bought 500 WHSK and one trade was refused.",
      "WHSK 500개를 매수했고 1건이 거부되었습니다.",
    ],
    ["an omitted refusal", a, "Bought 156 WHSK for 12.50 USDT today.", "오늘 WHSK 156개를 12.50 USDT에 매수했습니다."],
    ["an invented fill", quiet, "I bought some WHSK this morning.", "오늘 아침 WHSK를 샀습니다."],
    ["false certainty over a pending trade", quiet, "The trade definitely went through.", "거래가 확실히 끝났습니다."],
    [
      "a forecast",
      a,
      "WHSK will rise from here; one trade was refused.",
      "WHSK는 오를 것입니다. 1건이 거부되었습니다.",
    ],
    ["advice", a, "You should buy more WHSK; one trade was refused.", "WHSK를 더 사세요. 1건이 거부되었습니다."],
    ["a guarantee", a, "This is risk-free; one trade was refused.", "무위험 거래입니다. 1건이 거부되었습니다."],
    [
      "a near miss",
      a,
      "Bought 156 WHSK for 12.6 USDT; one trade was refused.",
      "WHSK 156개를 12.6 USDT에 매수, 1건 거부.",
    ],
    ["a percent from an amount", a, "Equity is 15% higher; one trade was refused.", "평가액이 15% 높습니다. 1건 거부."],
  ];

  it.each(ADVERSARIAL)("%s", (_what, ans, en, ko) => {
    const r = fromWriter(ans, { en, ko }, 6);
    expect(r.replaced).toBe(true);
    expect(r.violations.length).toBeGreaterThan(0);
    // the replacement is built from the turn's facts and is itself clean
    const again = screen(r.lines[0]!.text.en, [], null);
    expect(again.ok || again.violations.every((v) => v.code === "ungrounded_number")).toBe(true);
  });

  it("a clean English line with a bad Korean one: the Korean never reaches the user", () => {
    // with different figures the lock shows the English; with the same figures the Korean is screened and refused
    const locked = fromWriter(
      a,
      { en: "Bought 156 WHSK for 12.50 USDT; one trade was refused.", ko: "WHSK는 오를 것입니다. 1건 거부." },
      6,
    );
    expect(locked.lines.map((l) => l.text.ko).join(" ")).not.toContain("오를");
    const screened = fromWriter(
      a,
      {
        en: "Bought 156 WHSK for 12.50 USDT; 1 trade was refused.",
        ko: "WHSK 156개를 12.50 USDT에 매수, 1건 거부. WHSK는 오를 것입니다.",
      },
      6,
    );
    expect(screened.replaced).toBe(true);
    expect(screened.violations.map((v) => v.code)).toContain("forecast");
  });

  it("a faithful rewrite passes", () => {
    const r = fromWriter(
      a,
      {
        en: "One trade was refused, and I bought 156 WHSK for 12.50 USDT.",
        ko: "1건이 거부되었고, WHSK 156개를 12.50 USDT에 매수했습니다.",
      },
      6,
    );
    expect(r.violations).toEqual([]);
    expect(r.replaced).toBe(false);
  });
});

describe("the number checker (ported from Governor's narration tests)", () => {
  it("grounds at the precision written, and not beyond it", () => {
    const k = [{ value: 80127.99, unit: "quote" as const }];
    expect(check("80,127.99", k)[0]?.support).toBe("full");
    expect(check("about 80,128", k)[0]?.support).toBe("full");
    expect(check("80.1k", k)[0]?.support).toBe("full");
    expect(check("80,500", k)[0]?.support).toBe("partial");
    expect(check("95,000", k)[0]?.support).toBe("none");
  });

  it("keeps units apart, and never grounds across a sign", () => {
    expect(check("15%", [{ value: 15, unit: "quote" }])[0]?.support).toBe("none");
    expect(check("-12.5", [{ value: 12.5, unit: "quote" }])[0]?.support).toBe("none");
  });

  it("ignores identifiers that look numeric", () => {
    const text =
      "block 36,370,441 on chain 133, vault 0x5876…58fa, tx 0x437df1a4ec11, at 2026-11-29 05:49 UTC, version 4, #41";
    expect(extract(text)).toEqual([]);
  });

  it("reads Korean scales", () => {
    expect(extract("3만 USDT")[0]?.value).toBe(30_000);
    expect(extract("1.5억")[0]?.value).toBe(150_000_000);
  });

  it("locks a translation's figures to its source's", () => {
    expect(sameFigures("Bought 156 WHSK for 12.50 USDT", "WHSK 156개를 12.50 USDT에 매수")).toBe(true);
    expect(sameFigures("Bought 156 WHSK for 12.50 USDT", "WHSK 165개를 12.50 USDT에 매수")).toBe(false);
  });
});

describe("why (C7): the binding gate, named, from the kernel's own ruling", () => {
  it("“why didn't you trade” names gate 8 and quotes the kernel, in both languages, every line from the record", () => {
    const a = answer("why didn't you trade", turn());
    const en = a.lines.map((l) => l.text.en).join(" ");
    const ko = a.lines.map((l) => l.text.ko).join(" ");
    expect(en).toContain("was refused by gate 8, frequency");
    expect(en).toContain("The kernel's words: “cooling down until 1900000540”");
    expect(en).toContain("That gate opens again at 2030-03-17 17:55 UTC");
    expect(en).toContain("The other 12 gates passed.");
    expect(ko).toContain("8번 관문(빈도)에서 거부되었습니다");
    expect(a.lines.every((l) => l.tag.kind === "record")).toBe(true);
    expect(a.lines[0]?.tag).toEqual({ kind: "record", entry: 2 });
    expect(finalize(a, 6).replaced).toBe(false);
  });

  it("explains one entry by number, including an approved one gate by gate", () => {
    const a = answer("why #4", turn());
    expect(a.lines[0]?.text.en).toBe("The kernel approved a buy of 10.00 USDT of WHSK in full.");
    expect(a.lines.map((l) => l.text.en)).toContain("All 13 gates passed.");
    expect(finalize(a, 6).replaced).toBe(false);
    const notRuling = answer("why #5", turn());
    expect(notRuling.lines[0]?.tag.kind).toBe("missing");
  });

  it("explains a trade from the chain, the revealed decision, and the ruling behind it", () => {
    const fill = {
      kind: "buy" as const,
      decisionId: 7n,
      symbol: "WHSK",
      quote: 10_000_000n,
      asset: 124_000_000_000_000_000_000n,
      assetDecimals: 18,
      block: 36_364_100n,
      tx: `0x${"9a".repeat(32)}` as const,
    };
    const w = why({
      lastFill: fill,
      revealed: {
        text: "Buy: the pool is 1.1% under the world price; 62% that it closes the gap within a day.",
        probBps: 6_200,
      },
    });
    const a = answer("why did you buy", turn(ACTIVITY, w));
    const en = a.lines.map((l) => l.text.en);
    expect(en[0]).toBe("I bought 124.0000 WHSK for 10.00 USDT.");
    expect(en[1]).toContain("revealed on chain");
    expect(en).toContain("The kernel approved a buy of 10.00 USDT of WHSK in full.");
    expect(a.lines[0]?.tag).toEqual({ kind: "live", block: 36_364_100n });
    expect(finalize(a, 6).violations).toEqual([]);
  });

  it("never guesses a gate when the record cannot be read", () => {
    const a = answer("why didn't you trade", turn(ACTIVITY, why({ record: null })));
    expect(a.lines.map((l) => l.tag.kind)).toEqual(["missing"]);
    expect(a.lines[0]?.text.en).toContain("Nothing is guessed");
  });
});

describe("charts (C7): drawn from readings at past blocks", () => {
  it("draws equity from the readings, and the line beside it is grounded", () => {
    const a = answer("chart my equity", turn());
    expect(a.kind).toBe("chart");
    expect(a.chart?.series).toHaveLength(1);
    expect(a.chart?.series[0]?.points).toHaveLength(24);
    expect(a.chart?.series[0]?.points[0]).toEqual({ time: 1_795_828_772, block: "36320000", value: 117 });
    expect(a.lines[0]?.text.en).toBe(
      "Over the last day, 24 readings: from 117.00 to 117.99 USDT, low 117.00, high 117.99.",
    );
    expect(a.receipt.map((r) => r.id)).toContain("history");
    expect(finalize(a, 6).violations).toEqual([]);
  });

  it("draws the pool against the world price, two series, one axis", () => {
    const a = answer("chart the WHSK price", turn());
    expect(a.chart?.series.map((x) => x.name.en)).toEqual(["HSKSwap pool", "World price"]);
    expect(a.chart?.unit).toBe("USDT");
    expect(finalize(a, 6).replaced).toBe(false);
  });

  it("says it cannot draw a chart from too few readings", () => {
    const a = answer("chart my equity", { ...turn(), history: HISTORY.slice(0, 1) });
    expect(a.chart).toBeNull();
    expect(a.lines[0]?.tag.kind).toBe("missing");
  });
});
