/**
 * The landing page's facts and words (E6). Every figure comes from what the server read when it served the page: the
 * price watch's latest view, the vault's limits at a block, the deployment record. The prose states only what the
 * contracts and the kernel do, each checked in their source (`MandateVault.sol`, `kernel/gates.py`).
 */
import type { Mandate, Field } from "./controls/mandate";
import { waitText } from "./controls/proposal";
import type { Bilingual, Lang } from "./i18n";
import { DURATION_UNITS, FORM, formValue, sentenceParts, type RangeContext } from "./limits/form";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** The asset each world feed prices (the recorder writes the feed's name). */
const ASSET_OF: Readonly<Record<string, string>> = { HSK: "WHSK", ETH: "WETH", BTC: "WBTC" };

export interface SpreadRow {
  readonly world: string;
  readonly premium_bps: string;
  readonly round_trip_bps: string;
  readonly action: string;
}

export type Watch =
  | { readonly kind: "none"; readonly why: string }
  | {
      readonly kind: "gap";
      /** "WHSK / USDT" */
      readonly pair: string;
      /** The gap between the pool and the world, in whole basis points. */
      readonly gapBps: number;
      /** What a round trip costs at the watch's size, in whole basis points. */
      readonly costBps: number;
      /** Whether any pool's gap was worth more than its cost (the core's own action for it). */
      readonly pays: boolean;
      readonly atMs: number;
      readonly block: number;
      /** The chain the watch read: it watches HSKSwap on mainnet, where the venue's real liquidity is. */
      readonly chainId: number | null;
      readonly stale: boolean;
    };

/** The widest gap the price watch saw at its latest frame, against what trading it would cost. */
export function watch(
  view: {
    readonly atMs: number;
    readonly block: number;
    readonly chainId?: number;
    readonly rows: readonly unknown[];
  } | null,
  why: string | null,
  nowMs: number,
  staleMs: number,
): Watch {
  if (view === null) return { kind: "none", why: why ?? "the price watch has written nothing yet" };
  const rows = view.rows as readonly SpreadRow[];
  const widest = [...rows]
    .filter((r) => Number.isFinite(Number(r.premium_bps)) && Number.isFinite(Number(r.round_trip_bps)))
    .sort((a, b) => Math.abs(Number(b.premium_bps)) - Math.abs(Number(a.premium_bps)))[0];
  if (widest === undefined) return { kind: "none", why: "the price watch's latest frame priced no pool" };
  return {
    kind: "gap",
    pair: `${ASSET_OF[widest.world] ?? widest.world} / USDT`,
    gapBps: Math.round(Math.abs(Number(widest.premium_bps))),
    costBps: Math.round(Number(widest.round_trip_bps)),
    pays: rows.some((r) => r.action !== "stand down"),
    atMs: view.atMs,
    block: view.block,
    chainId: typeof view.chainId === "number" ? view.chainId : null,
    stale: nowMs - view.atMs > staleMs,
  };
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const dayUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const block = (n: number): string => n.toLocaleString("en-US");

/** The pill before the watch's line, saying what kind of line it is. */
export function watchLabel(w: Watch): Bilingual {
  if (w.kind === "none") return bi("Price watch", "가격 관찰");
  return w.pays ? bi("Worth watching", "지켜볼 차이") : bi("What it passes on", "하지 않는 거래");
}

const NET: Readonly<Record<number, Bilingual>> = {
  177: bi("mainnet", "메인넷"),
  133: bi("testnet", "테스트넷"),
};

/** The watch in one sentence: the weak number first, its block named with its chain. */
export function watchLine(w: Watch, lang: Lang): string {
  if (w.kind === "none")
    return lang === "en"
      ? "The price watch is not running here, so there is no gap to show right now."
      : "이곳에서는 가격 관찰이 돌고 있지 않아 지금 보여 줄 가격 차이가 없습니다.";
  const when = w.stale ? `${dayUtc(w.atMs)} ${utc(w.atMs)}` : utc(w.atMs);
  const net = w.chainId === null ? null : (NET[w.chainId] ?? null);
  const where =
    lang === "en"
      ? net === null
        ? "HSKSwap"
        : `HSKSwap on ${net.en}`
      : net === null
        ? "HSKSwap"
        : `${net.ko} HSKSwap`;
  const at =
    lang === "en"
      ? `${net === null ? "" : `${net.en} `}block ${block(w.block)}`
      : `${net === null ? "" : `${net.ko} `}블록 ${block(w.block)}`;
  if (!w.pays)
    return lang === "en"
      ? `Daruma passes on trades that do not pay for themselves. At its last look at ${where} (${when}, ${at}), the widest gap against the world was ${w.pair} at ${w.gapBps} bp, and a round trip costs ${w.costBps} bp, so it did not trade.`
      : `다루마는 비용을 넘지 못하는 거래를 하지 않습니다. ${where}의 마지막 확인(${when}, ${at})에서 시장 가격과의 가장 큰 차이는 ${w.pair} ${w.gapBps}bp였고, 왕복 비용이 ${w.costBps}bp라 거래하지 않았습니다.`;
  return lang === "en"
    ? `At its last look at ${where} (${when}, ${at}), a gap was worth watching: ${w.pair} at ${w.gapBps} bp against a round trip of ${w.costBps} bp. The kernel's gates still decide whether it trades.`
    : `${where}의 마지막 확인(${when}, ${at})에서 지켜볼 만한 차이가 있었습니다: ${w.pair} ${w.gapBps}bp, 왕복 비용 ${w.costBps}bp. 거래 여부는 여전히 커널의 관문이 정합니다.`;
}

/** The limits a visitor most needs, as the limits screen says them. */
export const KEY_RULES: readonly Field[] = [
  "maxTradeQuote",
  "maxTradesPerDay",
  "dailyLossBps",
  "stopLossBps",
  "maxAssetBps",
  "minCashBps",
];

/** The exit rules among the key limits, said when the owner has switched them off (zero). */
const OFF: Readonly<Partial<Record<Field, Bilingual>>> = {
  stopLossBps: bi(
    "No stop loss is set: a falling position is not closed by this rule.",
    "손절이 꺼져 있어 떨어지는 포지션을 이 규칙으로 닫지 않습니다.",
  ),
};

/** One limit as a sentence with its value, in the limits form's own words; an exit rule set to zero is said off. */
export function ruleLine(field: Field, m: Mandate, c: RangeContext, lang: Lang): string {
  const spec = FORM.find((s) => s.field === field);
  if (spec === undefined) throw new Error(`no sentence for ${field}`);
  const v = formValue(field, m, c);
  const [before, after] = sentenceParts(spec, lang);
  if (spec.zeroIsOff && v.text === "0") {
    const off = OFF[field];
    if (off === undefined) throw new Error(`no words for ${field} switched off`);
    return off[lang];
  }
  const unit =
    spec.kind === "duration"
      ? ` ${DURATION_UNITS.find((u) => u.unit === v.unit)?.name[lang] ?? v.unit}`
      : v.unit === "%"
        ? "%"
        : v.unit === ""
          ? ""
          : ` ${v.unit}`;
  return `${before}${v.text}${unit}${after}`;
}

/** What the agent's key may do in the vault: `swap` through every gate, `tighten`, `pauseEntries`, `heartbeat`. */
export const CAN: readonly Bilingual[] = [
  bi(
    "Make a swap on a pool you listed, and only one that passes every check in the vault.",
    "등록한 풀에서, 금고의 모든 검사를 통과한 스왑만 하기.",
  ),
  bi("Make a limit tighter, or stop new buying.", "한도를 더 좁히거나 새 매수를 멈추기."),
  bi("Send its heartbeat, so the vault knows it is alive.", "살아 있음을 알리는 신호 보내기."),
];

/** What it cannot: the vault's owner-only and owner-or-guardian functions. */
export const CANNOT: readonly Bilingual[] = [
  bi("Withdraw, or send your money anywhere.", "출금하거나 돈을 어디로든 보내기."),
  bi("Loosen a limit, or add a pool.", "한도를 느슨하게 하거나 풀을 추가하기."),
  bi("Change who owns the vault, its guardian or its own key.", "금고의 주인, 보호자, 자기 키를 바꾸기."),
];

/** Only the owner's signature changes a limit; a looser one waits the vault's own delay. */
export function signatureLine(loosenDelayS: number, lang: Lang): string {
  const wait = waitText(loosenDelayS)[lang];
  return lang === "en"
    ? `The chat reads what you mean and drafts the change; it cannot sign. A tighter limit applies when your wallet signs it. A looser one waits ${wait} in the vault before it can apply, and you can cancel it until then.`
    : `대화는 뜻을 읽고 변경안을 만들 뿐 서명할 수 없습니다. 더 좁은 한도는 지갑으로 서명하면 바로 적용됩니다. 더 느슨한 한도는 금고에서 ${wait}을 기다린 뒤에야 적용되며, 그전까지 취소할 수 있습니다.`;
}

/** One trade, in the order the code takes it: the spine, the kernel's 13 gates, the vault's gates, the book. */
export const STEPS: readonly { readonly title: Bilingual; readonly body: Bilingual }[] = [
  {
    title: bi("Read", "읽기"),
    body: bi(
      "The pool's price and the world's, the vault and its limits, all at one block.",
      "풀 가격과 시장 가격, 금고와 한도를 모두 한 블록에서 읽습니다.",
    ),
  },
  {
    title: bi("Rule", "판정"),
    body: bi(
      "Thirteen gates rule on the trade, from freshness and size to whether the gap pays its cost. The trade is simulated first. Every gate's verdict goes into a signed record.",
      "신선도와 크기부터 차이가 비용을 넘는지까지 13개 관문이 거래를 판정합니다. 거래는 먼저 시뮬레이션됩니다. 모든 관문의 판정이 서명된 기록에 남습니다.",
    ),
  },
  {
    title: bi("Commit", "약속"),
    body: bi(
      "The decision is committed on chain before the trade, and the vault accepts only the trade it committed to.",
      "결정은 거래 전에 체인에 약속되고, 금고는 약속한 그 거래만 받아들입니다.",
    ),
  },
  {
    title: bi("Check again", "다시 검사"),
    body: bi(
      "The vault checks your limits once more on chain and reverts anything outside them. Then the decision is revealed for anyone to read.",
      "금고가 체인에서 한도를 한 번 더 검사하고 벗어나는 것은 되돌립니다. 그다음 결정이 공개되어 누구나 읽을 수 있습니다.",
    ),
  },
];

/** Questions that open the chat with the question filled in, each one answered from the chain today. */
export const ASK: readonly Bilingual[] = [
  bi("What am I holding?", "뭘 갖고 있어?"),
  bi("What are my limits?", "한도 알려줘"),
  bi("Is WHSK cheap here?", "지금 WHSK 싸?"),
  bi("Why didn't you trade?", "왜 거래 안 했어?"),
];
