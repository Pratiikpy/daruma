/**
 * A question in plain English or Korean to an answer built from what the turn read (PRD C3). The router is rules, like
 * the controls' parser, and the builders write every figure through `Figures`, which formats it and records the exact
 * value it came from, so the number checker can ground each one. Every line carries its source; the receipt lists
 * what was read.
 *
 * The router's closed set follows ARCHITECTURE 5.14 step 1 and PRODUCT 6.1; ARGUS's rule that the model reads and the
 * code computes (`harvest/own-argus-bitget.md` 3.1) is why no figure here comes from anywhere but a tool result.
 */
import { priceAtTick, type CardFacts, type LiveCard } from "../card";
import { parseAll } from "../controls/parse";
import { isRuleMessage } from "../rules/parse";
import type { Bilingual, VaultState } from "../controls/proposal";
import { LABEL, show } from "../controls/fields";
import { Figures } from "./figures";
import { explainWhy, type WhyFacts } from "./why";
import { buildChart, chartAsk, type Chart, type ChartReading } from "./chart";
import type { Unit } from "./numbers";
import type { Activity, Answer, AnswerKind, Line, Source, Tag } from "./types";

export interface Turn {
  readonly card: CardFacts;
  readonly built: LiveCard;
  readonly vault: VaultState;
  readonly activity: Activity | null;
  /** For a "why" question: the record and the latest trade on chain. */
  readonly why?: WhyFacts;
  /** For a chart: readings at past blocks over the last day. */
  readonly history?: readonly ChartReading[];
}

// in order: the first that matches wins, so help ("how do I change a limit") is read before limits
const RULES: ReadonlyArray<[AnswerKind, RegExp]> = [
  ["help", /\b(help|what can you do|how do i|commands?)\b|도움|도와|뭘 할 수|무엇을 할 수|사용법/i],
  ["why", /\bwhy\b|\/why|\bexplain (that|the|this|entry|#)|왜|이유/i],
  ["chart", /\b(chart|graph|plot|draw)\b|차트|그래프|추이/i],
  [
    "activity",
    /\b(what did (you|i|we) (do|trade)|what have you done|trades? (today|this week|so far)|recent trades|history|activity|refus\w*|turned down|blocked)\b|뭐 했|무엇을 했|오늘 거래|오늘 한 거래|거래 내역|최근 거래|거부된|거절된|활동/i,
  ],
  [
    "positions",
    /\b(holding|holdings|positions?|what (do|am) i (own|hold|holding)|(which|what) (assets|tokens|coins)|my (bags|assets|portfolio)|\/positions)\b|보유|포지션|뭘 갖고|무엇을 갖고|자산 현황/i,
  ],
  [
    "pnl",
    /\b(how am i doing|how are we doing|profit|loss|p&l|pnl|p n l|returns?|up or down|(made|make|making|lost) money|equity|worth)\b|수익|손익|얼마 벌|얼마 잃|평가액|잔고/i,
  ],
  ["limits", /\b(limits?|mandate|rules|allowed to|caps?|budget|how much can you)\b|한도|규칙|제한|맨데이트/i],
  ["market", /\b(price|prices|cheap|expensive|spreads?|market|quote|how much is)\b|가격|시세|비싸|싸|스프레드|시장/i],
  [
    "status",
    /\b(status|are you (alive|running|on|ok|working)|is the agent running|paused|halted|state|health|heartbeat)\b|상태|작동|살아 있|멈춰 있|정지 상태/i,
  ],
];

/** A question to its kind: the controls' parser first (a setting said in words), then the question rules. */
export function route(text: string): AnswerKind {
  const t = text.normalize("NFKC").trim();
  if (t.length === 0 || t.length > 280) return "unknown";
  if (/\?|\b(what|how|which|are|is|show|list|tell)\b|뭐|어떻|얼마|보여|알려|인가|나요|니\??$/i.test(t) === false) {
    // an order to buy or sell is a rule, before it could be read as a setting
    if (isRuleMessage(t)) return "rule";
    if (isSetting(t)) return "setting";
  }
  for (const [kind, re] of RULES) if (re.test(t)) return kind;
  return isSetting(t) ? "setting" : "unknown";
}

/** A message is a setting when any request in it reads as one (Z7a): the rest is said, not dropped, by the card. */
const isSetting = (t: string): boolean => parseAll(t).some((r) => r.intent.kind !== "unknown");

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const SIGN = (v: bigint) =>
  v > 0n
    ? { glyph: "▲", en: "up", ko: "상승" }
    : v < 0n
      ? { glyph: "▼", en: "down", ko: "하락" }
      : { glyph: "◇", en: "flat", ko: "변동 없음" };

/** One turn's answer for one question. */
export function answer(text: string, t: Turn): Answer {
  const kind = route(text);
  const f = new Figures();
  const block = t.card.block;
  const live: Tag = { kind: "live", block };
  const sym = t.built.quoteSymbol;
  const q = t.built.quoteDecimals;
  const sources: Source[] = [
    {
      id: "vault",
      what: bi(
        `The vault ${t.card.vault}, read on chain ${t.card.chainId}`,
        `금고 ${t.card.vault}, 체인 ${t.card.chainId}에서 읽음`,
      ),
      block,
    },
  ];
  const lines: Line[] = [];
  let chart: Chart | null = null;
  const say = (en: string, ko: string, tag: Tag = live) => lines.push({ text: bi(en, ko), tag });

  switch (kind) {
    case "chart": {
      const b = buildChart(chartAsk(text), t.history ?? [], q, sym, f);
      chart = b.chart;
      say(b.line.en, b.line.ko, b.chart === null ? { kind: "missing" } : { kind: "computed", from: ["history"] });
      if (b.chart !== null) {
        const h = t.history ?? [];
        sources.push({
          id: "history",
          what: bi(
            `Readings at ${h.length} past blocks, from block ${String(h[0]?.block)} to ${String(h.at(-1)?.block)}`,
            `과거 ${h.length}개 블록의 기록, 블록 ${String(h[0]?.block)}부터 ${String(h.at(-1)?.block)}까지`,
          ),
          block: h.at(-1)?.block ?? block,
        });
      }
      break;
    }
    case "why": {
      if (t.why === undefined) {
        say("I could not read what a why question needs this turn.", "이번에는 이유를 답할 자료를 읽지 못했습니다.", {
          kind: "missing",
        });
        break;
      }
      const w = explainWhy(text, t.why, f, block);
      lines.push(...w.lines);
      sources.push(...w.sources);
      break;
    }
    case "positions": {
      const ps = t.built.positions;
      say(`Cash: ${f.units(t.built.cash, q)} ${sym}.`, `현금: ${f.units(t.built.cash, q)} ${sym}.`);
      if (ps.length === 0) say("No open positions.", "열린 포지션이 없습니다.");
      for (const p of ps) {
        const qty = f.units(p.qty, p.assetDecimals, 4, "asset");
        const val = f.units(p.atPool.value, q);
        say(
          `${p.symbol}: ${qty}, worth ${val} ${sym} at the pool's price.`,
          `${p.symbol}: ${qty}, 풀 가격으로 ${val} ${sym}.`,
          { kind: "computed", from: ["vault", `pool:${p.symbol}`] },
        );
        sources.push({
          id: `pool:${p.symbol}`,
          what: bi(`The ${p.symbol} pool's price`, `${p.symbol} 풀 가격`),
          block,
        });
      }
      break;
    }
    case "pnl": {
      const c = t.built;
      say(
        `Equity at the pool's price: ${f.units(c.equityAtPool, q)} ${sym}.`,
        `풀 가격 기준 평가액: ${f.units(c.equityAtPool, q)} ${sym}.`,
        { kind: "computed", from: ["vault"] },
      );
      if (c.equityAtWorld !== null) {
        say(
          `At the world price: ${f.units(c.equityAtWorld, q)} ${sym}.`,
          `외부 가격 기준: ${f.units(c.equityAtWorld, q)} ${sym}.`,
          { kind: "computed", from: ["vault", "feed"] },
        );
        sources.push({
          id: "feed",
          what: bi("The world price the vault reads (ReferenceFeed)", "금고가 읽는 외부 가격(ReferenceFeed)"),
          block,
        });
      }
      if (c.today === null)
        say(`Today: unknown. ${c.todayNote?.en ?? ""}`.trim(), `오늘: 알 수 없음. ${c.todayNote?.ko ?? ""}`.trim(), {
          kind: "missing",
        });
      else {
        const s = SIGN(c.today);
        const amt = f.units(c.today < 0n ? -c.today : c.today, q);
        say(
          `Today: ${s.glyph} ${amt} ${sym} ${s.en}, at the vault's own valuation.`,
          `오늘: ${s.glyph} ${amt} ${sym} ${s.ko}, 금고 자체 평가 기준.`,
          { kind: "computed", from: ["vault"] },
        );
      }
      if (c.positions.length > 0) {
        const s = SIGN(c.openPnlAtPool);
        const amt = f.units(c.openPnlAtPool < 0n ? -c.openPnlAtPool : c.openPnlAtPool, q);
        say(
          `Open positions: ${s.glyph} ${amt} ${sym} ${s.en} at the pool's price.`,
          `열린 포지션: 풀 가격 기준 ${s.glyph} ${amt} ${sym} ${s.ko}.`,
          { kind: "computed", from: ["vault"] },
        );
      }
      say(
        "This is the vault's value on chain; it is not a forecast and says nothing about what comes next.",
        "체인에 있는 금고 가치입니다. 예측이 아니며 앞으로에 대해 말하지 않습니다.",
        { kind: "rule" },
      );
      break;
    }
    case "limits": {
      const m = t.vault.mandate;
      const d = { decimals: q, symbol: sym };
      for (const field of [
        "maxTradeQuote",
        "dailyNotionalQuote",
        "maxTradesPerDay",
        "cooldown",
        "dailyLossBps",
        "stopLossBps",
        "maxAssetBps",
        "minCashBps",
      ] as const) {
        const unit: Unit = field.endsWith("Bps")
          ? "percent"
          : field.endsWith("Quote")
            ? "quote"
            : field === "cooldown"
              ? "seconds"
              : "count";
        const en = f.field(show(field, m[field], d, "en"), unit);
        const ko = show(field, m[field], d, "ko");
        f.field(ko, unit);
        say(`${LABEL[field].en}: ${en}.`, `${LABEL[field].ko}: ${ko}.`);
      }
      say(
        "The vault enforces these on every trade; only your signature changes them, and loosening one waits.",
        "금고가 모든 거래에 이 한도를 강제합니다. 서명으로만 바뀌며, 완화는 대기 시간을 거칩니다.",
        { kind: "rule" },
      );
      break;
    }
    case "market": {
      for (const p of t.card.positions) {
        const pool = priceAtTick(p.poolTick, p.assetIsToken0);
        const ps = f.price(pool, p.assetDecimals, q);
        sources.push({
          id: `pool:${p.symbol}`,
          what: bi(`The ${p.symbol} pool on HSKSwap`, `HSKSwap ${p.symbol} 풀`),
          block,
        });
        if (!p.worldFresh) {
          say(
            `${p.symbol}: ${ps} ${sym} in the pool; the world price on chain is stale, so no comparison.`,
            `${p.symbol}: 풀 가격 ${ps} ${sym}. 체인의 외부 가격이 오래되어 비교하지 않습니다.`,
          );
          continue;
        }
        const world = priceAtTick(p.worldTick, p.assetIsToken0);
        const ws = f.price(world, p.assetDecimals, q);
        // the gap in basis points, exact: (pool - world) / world
        const gapBps = Number(((pool.num * world.den - world.num * pool.den) * 10_000n) / (world.num * pool.den));
        const gap = f.pct(Math.abs(gapBps));
        const dir =
          gapBps > 0 ? bi("dearer", "비쌉니다") : gapBps < 0 ? bi("cheaper", "쌉니다") : bi("level", "같습니다");
        say(
          `${p.symbol}: ${ps} ${sym} in the pool, ${ws} at the world price; the pool is ${gap} ${dir.en}.`,
          `${p.symbol}: 풀 ${ps} ${sym}, 외부 가격 ${ws}. 풀이 ${gap} ${dir.ko}.`,
          { kind: "computed", from: [`pool:${p.symbol}`, "feed"] },
        );
        sources.push({
          id: "feed",
          what: bi("The world price the vault reads (ReferenceFeed)", "금고가 읽는 외부 가격(ReferenceFeed)"),
          block,
        });
      }
      if (t.card.positions.length === 0) say("This vault lists no pool yet.", "이 금고에는 아직 풀이 없습니다.");
      say(
        "A gap is not a signal on its own: trading it costs pool fees, impact and gas.",
        "차이 자체는 신호가 아닙니다. 거래하면 풀 수수료, 가격 영향, 가스가 듭니다.",
        { kind: "rule" },
      );
      break;
    }
    case "status": {
      const st = t.built.state;
      const word =
        st === "trading"
          ? bi("trading inside its limits", "한도 안에서 거래 중")
          : st === "paused"
            ? bi("halted: nothing trades until the owner resumes", "중지됨: 소유자가 재개할 때까지 거래하지 않음")
            : st === "limits expired"
              ? bi("not trading: your limits have expired", "거래 안 함: 한도 기간이 끝났습니다")
              : st === "agent stopped"
                ? bi(
                    "not trading: the agent has stopped sending heartbeats",
                    "거래 안 함: 에이전트가 생존 신호를 멈췄습니다",
                  )
                : bi("new entries paused; exits still work", "신규 진입 멈춤, 청산은 작동");
      say(`State: ${word.en}.`, `상태: ${word.ko}.`);
      if (t.built.lastHeartbeat > 0) {
        const ago = f.count(Math.max(0, t.card.blockTime - t.built.lastHeartbeat));
        say(
          `The agent's last heartbeat was ${ago} s before this block.`,
          `에이전트의 마지막 신호는 이 블록보다 ${ago}초 전입니다.`,
        );
      } else say("The agent has not sent a heartbeat yet.", "에이전트가 아직 신호를 보내지 않았습니다.");
      break;
    }
    case "activity": {
      const a = t.activity;
      if (a === null) {
        say("I could not read the recent activity this turn.", "이번에는 최근 활동을 읽지 못했습니다.", {
          kind: "missing",
        });
        break;
      }
      sources.push({
        id: "events",
        what: bi(
          `The vault's events, blocks ${a.fromBlock} to ${a.toBlock}`,
          `금고 이벤트, 블록 ${a.fromBlock}~${a.toBlock}`,
        ),
        block: a.toBlock,
      });
      if (a.recordRead) sources.push({ id: "record", what: bi("The agent's signed record", "에이전트의 서명된 기록") });
      if (a.refusals.length > 0) {
        say(
          `Refused: ${f.count(a.refusals.length)} trade(s); no money moved on those.`,
          `거부: 거래 ${f.count(a.refusals.length)}건. 그 건들로는 돈이 움직이지 않았습니다.`,
          a.recordRead ? { kind: "record", entry: a.refusals[0]?.entry ?? 0 } : live,
        );
      }
      for (const fl of a.fills.slice(0, 5)) {
        const verb =
          fl.kind === "buy"
            ? bi("Bought", "매수")
            : fl.kind === "sell"
              ? bi("Sold", "매도")
              : fl.kind === "stop"
                ? bi("Stopped out of", "손절 매도")
                : bi("You sold", "소유자 매도");
        const qa = f.units(fl.asset, fl.assetDecimals, 4, "asset");
        const qq = f.units(fl.quote, q);
        say(`${verb.en} ${qa} ${fl.symbol} for ${qq} ${sym}.`, `${verb.ko}: ${fl.symbol} ${qa}, ${qq} ${sym}.`, {
          kind: "live",
          block: fl.block,
        });
      }
      if (a.fills.length > 5)
        say(`And ${f.count(a.fills.length - 5)} more.`, `그 밖에 ${f.count(a.fills.length - 5)}건.`);
      if (a.fills.length === 0 && a.refusals.length === 0)
        say("No trade was made or refused in this window.", "이 구간에는 거래도 거부도 없었습니다.");
      if (a.pending > 0)
        say(
          `${f.count(a.pending)} sent and not yet on chain; not fills.`,
          `${f.count(a.pending)}건은 보냈지만 아직 체인에 없습니다. 체결이 아닙니다.`,
        );
      if (!a.pendingRead)
        say(
          "The gateway could not be asked, so a trade sent and not yet on chain may be missing.",
          "게이트웨이에 묻지 못해, 보냈지만 아직 체인에 없는 거래가 빠졌을 수 있습니다.",
          { kind: "missing" },
        );
      if (!a.recordRead)
        say(
          "The signed record was not available, so refusals may be missing.",
          "서명된 기록을 읽지 못해 거부 내역이 빠졌을 수 있습니다.",
          { kind: "missing" },
        );
      break;
    }
    case "help":
      say(
        "Ask what I hold, how I am doing, my limits, the market, my status, or what I did today. Change a setting in plain words: “max 25 a trade”, “be more careful”, “stop trading WBTC”. Or give an order with a price limit: “buy 20 USDT of WHSK under 0.015”.",
        "보유 자산, 수익, 한도, 시장, 상태, 오늘 한 일을 물어보세요. 설정은 말로 바꿀 수 있습니다: “한 번에 25까지”, “더 조심해”, “WBTC 거래 그만”. 가격 한도가 있는 주문도 가능합니다: “WHSK를 0.015 이하에서 20 USDT 매수”.",
        { kind: "rule" },
      );
      // the examples' figures are the product's own words, not readings
      f.field("25", "plain");
      f.field("20", "plain");
      f.field("0.015", "plain");
      break;
    case "rule":
      say(
        "That reads as an order with a price limit: see below.",
        "가격 한도가 있는 주문으로 읽었습니다. 아래를 보세요.",
        { kind: "rule" },
      );
      break;
    case "setting":
      say("That is a request about your settings: see the card below.", "설정에 대한 요청입니다. 아래 카드를 보세요.", {
        kind: "rule",
      });
      break;
    case "unknown":
      say(
        "I answer from what I read on chain, and I did not read that as a question I can answer. Try “what am I holding” or “how am I doing”.",
        "체인에서 읽은 것으로만 답합니다. 답할 수 있는 질문으로 이해하지 못했습니다. “뭘 갖고 있어?”나 “수익 어때?”처럼 물어보세요.",
        { kind: "rule" },
      );
      break;
  }
  // the block and chain the turn read are figures too, and are written in the receipt
  f.count(Number(block));
  return { kind, lines, receipt: dedupe(sources), known: f.known, activity: t.activity, chart };
}

function dedupe(s: readonly Source[]): Source[] {
  const seen = new Set<string>();
  return s.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}
