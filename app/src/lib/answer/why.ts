/**
 * "Why" for any trade or refusal (PRD C7, F44). A refusal is explained from the signed record alone: the kernel's own
 * verdict for every gate, the binding one named, its words quoted. A trade is explained from the chain (the vault's
 * `Traded` event and the decision book's `Revealed` note, which anyone can check) and, when the record is there, from
 * the ruling that approved it, gate by gate. Adapted from the decision card of our T2 agent
 * (`harvest/own-t2-sentiment-agent.md`: the kernel's ruling guard by guard, the thesis, the fill, the outcome).
 */
import type { Bilingual } from "../controls/proposal";
import type { Figures } from "./figures";
import { GATES, type RecordView, type RulingView, type Verdict } from "./record";
import type { Fill, Line, Source, Tag } from "./types";

export type WhyAsk = "noTrade" | "trade" | "entry";

/** What a "why" question is about: a refusal, a trade, or one record entry ("why #41"). */
export function whyAsk(text: string): { ask: WhyAsk; entry?: number } {
  const t = text.normalize("NFKC").toLowerCase();
  const entry = /#\s?(\d{1,9})/.exec(t);
  if (entry?.[1] !== undefined) return { ask: "entry", entry: Number(entry[1]) };
  if (
    /\b(didn'?t|did not|no trade|not trade|won'?t|refus\w*|block\w*|skip\w*|hold off)\b|안 ?했|안 ?샀|안 ?팔|거부|거절|막|건너/.test(
      t,
    )
  )
    return { ask: "noTrade" };
  if (/\b(buy|bought|sell|sold|trade[ds]?|swap\w*|enter\w*|exit\w*)\b|샀|팔았|매수|매도|거래했/.test(t))
    return { ask: "trade" };
  return { ask: "noTrade" };
}

export interface WhyFacts {
  /** The verified record, or null when it could not be read. */
  readonly record: RecordView | null;
  /** The latest trade the chain shows in the window, if any. */
  readonly lastFill: Fill | null;
  /** The note that trade's decision revealed on chain, if found. */
  readonly revealed: { readonly text: string; readonly probBps: number } | null;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  /** The symbol of each pool the vault lists, to name a ruling's asset. */
  readonly symbolOf: (pool: string) => string | null;
  /** The decimals of a pool's asset, to write an amount sold. */
  readonly decimalsOf: (pool: string) => number;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const when = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function gateName(g: number): Bilingual {
  const n = GATES[g];
  return n === undefined ? bi(`gate ${g}`, `${g}번 관문`) : bi(`gate ${g}, ${n.en}`, `${g}번 관문(${n.ko})`);
}

/** The other gates' verdicts in one line: how many passed, and which fired or could not be judged. */
function others(r: RulingView, f: Figures): Bilingual {
  const rest = r.verdicts.filter((v) => v.gate !== r.bindingGate);
  const passed = rest.filter((v) => v.status === "PASSED" || v.status === "NOT_APPLICABLE").length;
  const odd = rest.filter((v: Verdict) => v.status === "FIRED" || v.status === "NOT_EVALUATED");
  const n = f.count(passed);
  const total = f.count(r.verdicts.length);
  if (odd.length === 0) {
    return r.bindingGate === null
      ? bi(`All ${total} gates passed.`, `${total}개 관문을 모두 통과했습니다.`)
      : bi(`The other ${n} gates passed.`, `나머지 ${n}개 관문은 통과했습니다.`);
  }
  const list = odd
    .map((v) => `${gateName(v.gate).en} (${v.status === "FIRED" ? "fired" : "could not judge"})`)
    .join("; ");
  const listKo = odd.map((v) => `${gateName(v.gate).ko}(${v.status === "FIRED" ? "작동" : "판단 불가"})`).join(", ");
  return bi(`Also: ${list}; ${n} passed.`, `그 밖에: ${listKo}. ${n}개는 통과.`);
}

function explainRuling(r: RulingView, w: WhyFacts, f: Figures, say: (t: Bilingual, tag: Tag) => void): void {
  const tag: Tag = { kind: "record", entry: r.entry };
  const sym = w.symbolOf(r.pool) ?? "the asset";
  const amount = r.buy
    ? `${f.units(r.amountIn, w.quoteDecimals)} ${w.quoteSymbol} of ${sym}`
    : `${f.units(r.amountIn, w.decimalsOf(r.pool), 4, "asset")} ${sym}`;
  const amountKo = r.buy
    ? `${sym} ${f.units(r.amountIn, w.quoteDecimals)} ${w.quoteSymbol}어치`
    : `${sym} ${f.units(r.amountIn, w.decimalsOf(r.pool), 4, "asset")}`;
  const verb = r.buy ? bi("a buy", "매수") : bi("a sale", "매도");
  if (r.refused && r.bindingGate !== null) {
    const g = gateName(r.bindingGate);
    say(
      bi(
        `The trade I wanted at ${r.at.slice(0, 16).replace("T", " ")} UTC, ${verb.en} of ${amount}, was refused by ${g.en}.`,
        `${r.at.slice(0, 16).replace("T", " ")} UTC에 원했던 거래(${amountKo} ${verb.ko})는 ${g.ko}에서 거부되었습니다.`,
      ),
      tag,
    );
    // the kernel's words, as recorded: quoted, so they are the record's and not a translation of it
    const words = f.field(r.bindingReason.replace(/^gate \d+ \w+: /, ""), "plain");
    say(bi(`The kernel's words: “${words}”.`, `커널 기록 원문: “${words}”.`), tag);
    const until = r.verdicts.find((v) => v.gate === r.bindingGate)?.until ?? null;
    if (until !== null)
      say(bi(`That gate opens again at ${when(until)}.`, `그 관문은 ${when(until)}에 다시 열립니다.`), tag);
  } else if (r.approvedAmountIn < r.amountIn && r.bindingGate !== null) {
    const g = gateName(r.bindingGate);
    say(
      bi(
        `The trade I wanted, ${verb.en} of ${amount}, was narrowed by ${g.en} to ${f.units(r.approvedAmountIn, r.buy ? w.quoteDecimals : w.decimalsOf(r.pool))}.`,
        `원했던 거래(${amountKo} ${verb.ko})는 ${g.ko}에서 ${f.units(r.approvedAmountIn, r.buy ? w.quoteDecimals : w.decimalsOf(r.pool))}로 줄었습니다.`,
      ),
      tag,
    );
  } else {
    say(
      bi(`The kernel approved ${verb.en} of ${amount} in full.`, `커널이 ${amountKo} ${verb.ko}를 전액 승인했습니다.`),
      tag,
    );
  }
  say(others(r, f), tag);
  if (r.reason.length > 0) {
    const reason = f.field(r.reason, "plain");
    say(bi(`What the planner saw: “${reason}”.`, `플래너가 본 것: “${reason}”.`), tag);
  }
}

/** The lines of a "why" answer; the sources it read are added to the receipt. */
export function explainWhy(text: string, w: WhyFacts, f: Figures, block: bigint): { lines: Line[]; sources: Source[] } {
  const lines: Line[] = [];
  const sources: Source[] = [];
  const say = (t: Bilingual, tag: Tag) => lines.push({ text: t, tag });
  const { ask, entry } = whyAsk(text);
  if (w.record !== null)
    sources.push({ id: "record", what: bi("The agent's signed record, verified", "에이전트의 서명된 기록(검증됨)") });

  if (ask === "trade") {
    const fill = w.lastFill;
    if (fill === null) {
      say(
        bi("The chain shows no trade by the vault in the last day.", "체인에는 지난 하루 동안 금고의 거래가 없습니다."),
        { kind: "live", block },
      );
    } else {
      sources.push({ id: "trade", what: bi("The vault's Traded event", "금고의 Traded 이벤트"), block: fill.block });
      const verb =
        fill.kind === "buy"
          ? bi("bought", "매수")
          : fill.kind === "sell"
            ? bi("sold", "매도")
            : bi("sold on a stop", "손절 매도");
      say(
        bi(
          `I ${verb.en} ${f.units(fill.asset, fill.assetDecimals, 4, "asset")} ${fill.symbol} for ${f.units(fill.quote, w.quoteDecimals)} ${w.quoteSymbol}.`,
          `${fill.symbol} ${f.units(fill.asset, fill.assetDecimals, 4, "asset")}을(를) ${f.units(fill.quote, w.quoteDecimals)} ${w.quoteSymbol}에 ${verb.ko}했습니다.`,
        ),
        { kind: "live", block: fill.block },
      );
      if (w.revealed !== null) {
        sources.push({
          id: "book",
          what: bi("The decision book's Revealed note", "결정 장부의 Revealed 기록"),
          block: fill.block,
        });
        const said = f.field(w.revealed.text, "plain");
        say(
          bi(
            `The decision, committed before the trade and revealed on chain: “${said}” (${f.pct(w.revealed.probBps)} that it holds).`,
            `거래 전에 확정하고 체인에 공개한 결정: “${said}” (맞을 확률 ${f.pct(w.revealed.probBps)}).`,
          ),
          { kind: "live", block: fill.block },
        );
      }
      const d = w.record?.decisions.find(
        (x) => fill.decisionId !== undefined && BigInt(x.decisionId) === fill.decisionId,
      );
      const r = d === undefined ? undefined : w.record?.rulings.find((x) => x.entry === d.ruling);
      if (r !== undefined) explainRuling(r, w, f, say);
      else if (fill.kind === "stop") {
        say(
          bi(
            "A stop sells by the vault's own exit rule; no ruling is needed.",
            "손절은 금고 자체의 청산 규칙으로 팔며 판정이 필요 없습니다.",
          ),
          { kind: "rule" },
        );
      }
    }
  } else if (w.record === null) {
    say(
      bi(
        "The signed record could not be read, so I cannot say which gate refused a trade. Nothing is guessed.",
        "서명된 기록을 읽지 못해 어느 관문이 거래를 거부했는지 말할 수 없습니다. 추측하지 않습니다.",
      ),
      { kind: "missing" },
    );
  } else {
    const rulings = w.record.rulings;
    const r =
      ask === "entry"
        ? rulings.find((x) => x.entry === entry)
        : [...rulings].reverse().find((x) => x.refused || x.approvedAmountIn < x.amountIn);
    if (r !== undefined) explainRuling(r, w, f, say);
    else if (ask === "entry") {
      say(bi(`Record entry #${String(entry)} is not a ruling.`, `기록 #${String(entry)}은 판정이 아닙니다.`), {
        kind: "missing",
      });
    } else {
      const last = rulings.at(-1);
      if (last === undefined) {
        say(
          bi(
            "The record holds no ruling yet: the agent has not asked to trade.",
            "기록에 아직 판정이 없습니다. 에이전트가 거래를 요청하지 않았습니다.",
          ),
          { kind: "record", entry: 0 },
        );
      } else {
        say(
          bi(
            "No trade the agent asked for was refused or narrowed.",
            "에이전트가 요청한 거래 중 거부되거나 줄어든 것은 없습니다.",
          ),
          { kind: "record", entry: last.entry },
        );
        explainRuling(last, w, f, say);
      }
    }
  }
  return { lines, sources };
}
