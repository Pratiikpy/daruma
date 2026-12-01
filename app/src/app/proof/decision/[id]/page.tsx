// One decision in full (PRODUCT 4.5; the link part of PRD V8): at its own address, read without an account. The chain's
// part (the book's decision, its commitment, reveal, swap and settlement transactions, the anchors) is read at the
// latest block; the agent's part (what it saw, the ruling gate by gate, the plan, what was sent, the fill) comes from
// its signed record, believed only when `@daruma/verify` finds every hash and signature whole, and joined to the
// chain by the chain's own transaction hashes.
import "../../../limits/limits.css";
import "../../../desk/desk.css";
import "../../proof.css";
import "./decision.css";
import Link from "next/link";
import { mascotSvg, type MascotState } from "@daruma/brand";
import { formatUnits } from "../../../../lib/card";
import { CHAINS, explorerAddress, explorerTx } from "../../../../lib/chains";
import { RECORD_FILE, replayCommand, verifyRecordCommand, type AnchorSource } from "../../../../lib/commands";
import { assemble, GATES, type DecisionRecord, type Ruling, type Snapshot } from "../../../../lib/decision";
import type { Bilingual, Lang, Theme } from "../../../../lib/i18n";
import { noteSentence, outcomeLines, tickPrice, UNREVEALED, type PoolIn } from "../../../../lib/proof";
import { birthBlock } from "../../../../server/birth";
import { live } from "../../../../server/live";
import { readMode } from "../../../../server/nodeMode";
import { readPrefs } from "../../../../server/prefs";
import { readOneDecisionWithin, type DecisionFacts, type OneDecision } from "../../../../server/proof";
import { PendingRead } from "../../../../client/PendingRead";
import { readSignedRecord, recordFromEnv } from "../../../../server/record";
import type { Entry } from "../../../../lib/answer/record";

export const dynamic = "force-dynamic";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
/** The label the core writes on a testnet markout (core/src/daruma_core/spine/run.py, `record_markouts`). */
const TESTNET_REFERENCE = "testnet: the pool's own hour average, not a world price";

const T = {
  back: bi("All decisions", "모든 결정"),
  none: bi("The book holds no decision #{id}.", "장부에 결정 #{id}이(가) 없습니다."),
  failed: bi(
    "Could not read the decision book from HSK Chain just now.",
    "지금 HSK Chain에서 결정 장부를 읽지 못했습니다.",
  ),
  moments: bi("Three moments", "세 순간"),
  committed: bi("Committed, one eye", "약속, 한쪽 눈"),
  revealed: bi("Revealed", "공개"),
  traded: bi("Traded", "거래"),
  settled: bi("Settled, two eyes", "정산, 두 눈"),
  notYet: bi("not yet", "아직"),
  claim: bi("The claim", "주장"),
  saw: bi("What it saw", "본 것"),
  ruling: bi("The ruling, gate by gate", "판정, 관문마다"),
  plan: bi("The plan", "계획"),
  sent: bi("What was sent", "보낸 것"),
  turned: bi("How it turned out", "결과"),
  marked: bi("Marked after the fill", "체결 후 평가"),
  footer: bi("In the record", "기록 속 위치"),
  noRecord: bi(
    "This site does not publish the agent's signed record, so what it saw and its ruling cannot be shown here; the chain's part is above.",
    "이 사이트는 에이전트의 서명 기록을 공개하지 않아, 본 것과 판정은 여기서 보여 줄 수 없습니다. 체인의 부분은 위에 있습니다.",
  ),
  badRecord: bi(
    "The agent's signed record could not be read or did not verify, so nothing from it is shown.",
    "에이전트의 서명 기록을 읽지 못했거나 검증되지 않아 아무것도 보여 주지 않습니다.",
  ),
  notInRecord: bi(
    "The record that verified here holds no entry for this decision.",
    "여기서 검증된 기록에는 이 결정의 항목이 없습니다.",
  ),
  kernelWords: bi("in the kernel's own words", "커널이 쓴 그대로"),
} as const;

const STATUS: Readonly<Record<string, Bilingual>> = {
  PASSED: bi("passed", "통과"),
  FIRED: bi("refused", "거절"),
  NOT_EVALUATED: bi("not reached", "도달 안 함"),
  NOT_APPLICABLE: bi("does not apply", "해당 없음"),
};

const FACE: Readonly<Record<DecisionFacts["status"], MascotState>> = {
  committed: "committed",
  revealed: "committed",
  settled: "settled",
  unrevealed: "settled",
};

const fill = (s: string, v: Record<string, string | number>): string =>
  Object.entries(v).reduce((a, [k, x]) => a.replace(`{${k}}`, String(x)), s);
const blockText = (b: bigint, lang: Lang) => `${lang === "en" ? "block" : "블록"} ${b.toLocaleString("en-US")}`;
/** A large integer in a form a person reads: 4.36 × 10^21. */
const compact = (v: bigint): string => {
  const digits = v.toString();
  if (digits.length <= 9) return v.toLocaleString("en-US");
  return `${digits[0]}.${digits.slice(1, 3)} × 10^${digits.length - 1}`;
};
/** Gas paid: in HSK when it is worth writing so, in wei when it is a few wei (a fork's or a quiet testnet's price). */
const gas = (wei: bigint): string =>
  wei >= 10n ** 12n ? `${formatUnits(wei, 18, 6)} HSK` : `${wei.toLocaleString("en-US")} wei`;
const utc = (t: number) => `${new Date(t * 1_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export default async function DecisionPage({ params }: { params: Promise<{ id: string }> }) {
  const { lang, theme } = await readPrefs();
  const { id: raw } = await params;
  const id = /^\d{1,9}$/.test(raw) ? Number(raw) : -1;
  const l = live();
  const read = await readOneDecisionWithin(l.client, l.config.vault, id);
  const one: OneDecision | null = read.kind === "ok" ? read.one : null;
  const failed = read.kind === "failed";
  const src = recordFromEnv();
  const entries: Entry[] | null = src === null ? null : await readSignedRecord(src);
  const d = one?.decision ?? null;
  const record =
    d === null || entries === null
      ? null
      : assemble(d.id, entries, { commit: d.tx.commit, reveal: d.tx.reveal, swap: d.tx.swap, settle: d.tx.settle });
  const anchors = record === null ? undefined : await anchorSource(l);
  return (
    <main className="shell limits desk proof decision-page">
      <p>
        <Link href="/proof" prefetch={false}>
          ← {T.back[lang]}
        </Link>
      </p>
      {/* with no decision read, the page still names the one asked for: the heading is the page's, not the decision's */}
      {d === null ? (
        <h1 className="dm-display">
          {lang === "en" ? "Decision" : "결정"} #{raw.slice(0, 12)}
        </h1>
      ) : null}
      {failed ? <p className="banner refuse">{T.failed[lang]}</p> : null}
      {read.kind === "pending" ? <PendingRead what={{ en: "this decision", ko: "이 결정" }} lang={lang} /> : null}
      {one !== null && d === null ? <p className="empty">{fill(T.none[lang], { id: raw.slice(0, 12) })}</p> : null}
      {one !== null && d !== null ? (
        <>
          <Head d={d} one={one} record={record} lang={lang} theme={theme} />
          <Moments d={d} one={one} record={record} lang={lang} />
          {src === null ? (
            <p className="dm-source">{T.noRecord[lang]}</p>
          ) : entries === null ? (
            <p className="banner refuse">{T.badRecord[lang]}</p>
          ) : record === null ? (
            <p className="dm-source">{T.notInRecord[lang]}</p>
          ) : (
            <RecordParts r={record} one={one} lang={lang} anchors={anchors} />
          )}
        </>
      ) : null}
    </main>
  );
}

function poolOf(one: OneDecision): PoolIn | null {
  return one.pool === null
    ? null
    : { symbol: one.pool.symbol, decimals: one.pool.decimals, assetIsToken0: one.pool.assetIsToken0 };
}

function Head({
  d,
  one,
  record,
  lang,
  theme,
}: {
  d: DecisionFacts;
  one: OneDecision;
  record: DecisionRecord | null;
  lang: Lang;
  theme: Theme;
}) {
  const pool = poolOf(one);
  const verdict =
    record?.fill && pool
      ? lang === "en"
        ? `${record.trade?.buy === false ? "Sold" : "Bought"} ${formatUnits(record.fill.amountOut, record.trade?.buy === false ? one.quoteDecimals : pool.decimals, 4)} ${record.trade?.buy === false ? one.quoteSymbol : pool.symbol} for ${formatUnits(record.fill.amountIn, record.trade?.buy === false ? pool.decimals : one.quoteDecimals, 4)} ${record.trade?.buy === false ? pool.symbol : one.quoteSymbol}`
        : `${formatUnits(record.fill.amountIn, record.trade?.buy === false ? pool.decimals : one.quoteDecimals, 4)} ${record.trade?.buy === false ? pool.symbol : one.quoteSymbol}로 ${formatUnits(record.fill.amountOut, record.trade?.buy === false ? one.quoteDecimals : pool.decimals, 4)} ${record.trade?.buy === false ? one.quoteSymbol : pool.symbol} ${record.trade?.buy === false ? "매도" : "매수"}`
      : d.note === null
        ? d.status === "unrevealed"
          ? UNREVEALED[lang]
          : lang === "en"
            ? "Committed; its contents stay sealed until the agent reveals them."
            : "약속됨. 에이전트가 공개할 때까지 내용은 봉인되어 있습니다."
        : d.note.trade
          ? lang === "en"
            ? "Decided to trade."
            : "거래하기로 결정."
          : lang === "en"
            ? "Decided not to trade."
            : "거래하지 않기로 결정.";
  return (
    <header className="decision-head card">
      <span
        className="page-mascot"
        aria-hidden="true"
        // the brand kit draws the mascot as SVG from fixed shapes; nothing in it comes from outside
        dangerouslySetInnerHTML={{
          __html: mascotSvg({ state: FACE[d.status], size: 64, lang, theme, decorative: true }),
        }}
      />
      <div>
        <h1 className="dm-display">
          {lang === "en" ? "Decision" : "결정"} #{d.id}
        </h1>
        <p className="verdict">{verdict}</p>
        <p className="dm-source">
          {lang === "en" ? "committed" : "약속"} {utc(d.committedAt)} · {blockText(d.commitBlock, lang)} ·{" "}
          {lang === "en" ? `chain ${one.chainId}` : `체인 ${one.chainId}`}
          {d.note !== null ? ` · ${lang === "en" ? "stated" : "밝힌 확률"} ${(d.note.probBps / 100).toFixed(0)}%` : ""}
        </p>
      </div>
    </header>
  );
}

function TxLink({ tx, one, label }: { tx: string | null; one: OneDecision; label: string }) {
  if (tx === null) return null;
  const at = explorerTx(one.chainId, tx as `0x${string}`);
  return at === null ? (
    <code>{tx.slice(0, 10)}…</code>
  ) : (
    <a href={at} target="_blank" rel="noopener noreferrer">
      {label} ↗
    </a>
  );
}

function Moments({
  d,
  one,
  record,
  lang,
}: {
  d: DecisionFacts;
  one: OneDecision;
  record: DecisionRecord | null;
  lang: Lang;
}) {
  const pool = poolOf(one);
  const blockOf = (label: string) => record?.sent.find((s) => s.label === label)?.block ?? null;
  const revealBlock = blockOf("reveal");
  return (
    <section className="card" aria-labelledby="moments-title">
      <h2 id="moments-title" className="controls-title">
        {T.moments[lang]}
      </h2>
      <ol className="moments">
        <li className="moment done">
          <strong>{T.committed[lang]}</strong> · {blockText(d.commitBlock, lang)} ·{" "}
          <TxLink tx={d.tx.commit} one={one} label={lang === "en" ? "commit" : "약속"} />
          <p className="dm-source">
            {lang === "en"
              ? "Only the commitment's hash went on chain: the trade and the odds were fixed before anyone could see them."
              : "약속의 해시만 체인에 올라갔습니다. 거래와 확률은 누구도 보기 전에 정해졌습니다."}
          </p>
        </li>
        <li className={`moment ${d.tx.reveal === null && d.tx.swap === null ? "waiting" : "done"}`}>
          <strong>
            {T.revealed[lang]}
            {d.tx.swap === null ? "" : ` · ${T.traded[lang]}`}
          </strong>{" "}
          {d.tx.reveal === null && d.tx.swap === null ? (
            <span className="muted">{T.notYet[lang]}</span>
          ) : (
            <>
              {revealBlock === null ? null : <>· {blockText(revealBlock, lang)} </>}
              <TxLink tx={d.tx.reveal} one={one} label={lang === "en" ? "reveal" : "공개"} />{" "}
              {d.swapBlock === null ? null : (
                <>
                  · {blockText(d.swapBlock, lang)}{" "}
                  <TxLink tx={d.tx.swap} one={one} label={lang === "en" ? "swap" : "스왑"} />
                </>
              )}
            </>
          )}
          {d.swapBlock !== null ? (
            <p className="dm-source">
              {lang === "en"
                ? `The commitment (block ${d.commitBlock.toLocaleString("en-US")}) came ${(d.swapBlock - d.commitBlock).toString()} blocks before the swap (block ${d.swapBlock.toLocaleString("en-US")}); the vault accepts no swap from the same block.`
                : `약속(블록 ${d.commitBlock.toLocaleString("en-US")})이 스왑(블록 ${d.swapBlock.toLocaleString("en-US")})보다 ${(d.swapBlock - d.commitBlock).toString()}블록 먼저였습니다. 금고는 같은 블록의 스왑을 받지 않습니다.`}
            </p>
          ) : null}
          {d.text === null ? null : <blockquote className="said">“{d.text}”</blockquote>}
        </li>
        <li className={`moment ${d.settled === null ? "waiting" : "done"}`}>
          <strong>{T.settled[lang]}</strong>{" "}
          {d.settled === null ? (
            <span className="muted">
              {T.notYet[lang]}
              {d.note === null
                ? ""
                : ` · ${lang === "en" ? "measured at" : "측정 시각"} ${utc(d.committedAt + d.note.horizon)}`}
            </span>
          ) : (
            <>
              <TxLink tx={d.tx.settle} one={one} label={lang === "en" ? "settle" : "정산"} />
              {d.status === "unrevealed" ? (
                <p className="refuse">{UNREVEALED[lang]}</p>
              ) : (
                <ul className="outcome">
                  {outcomeLines(d.settled, pool, one.quoteDecimals, one.quoteSymbol, lang).map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              )}
              {d.settled.settler === null ? null : (
                <p className="dm-source">
                  {lang === "en" ? "settled by" : "정산한 주소"} <code>{d.settled.settler}</code>
                </p>
              )}
            </>
          )}
        </li>
      </ol>
      {d.note !== null && pool !== null ? (
        <>
          <h3>{T.claim[lang]}</h3>
          <p>
            {noteSentence(d.note, pool, { symbol: one.quoteSymbol, decimals: one.quoteDecimals }, d.committedAt, lang)}
          </p>
        </>
      ) : null}
    </section>
  );
}

function SawTable({ s, one, lang }: { s: Snapshot; one: OneDecision; lang: Lang }) {
  const pool = poolOf(one);
  const price = (t: number | null) =>
    t === null || pool === null ? "—" : `${tickPrice(t, pool, one.quoteDecimals)} ${one.quoteSymbol}`;
  const rows: [Bilingual, string][] = [
    [bi("Block", "블록"), s.block === null ? "—" : s.block.toLocaleString("en-US")],
    [bi("Pool price", "풀 가격"), price(s.spotTick)],
    [bi(`Pool average over ${s.twapWindow ?? "?"} s`, `${s.twapWindow ?? "?"}초 풀 평균`), price(s.twapTick)],
    [
      bi("World reference", "시장 기준 가격"),
      `${price(s.refTick)}${s.refAgeS === null ? "" : ` · ${s.refAgeS} s ${lang === "en" ? "old" : "전"}`}${s.refFresh === false ? (lang === "en" ? " · stale" : " · 오래됨") : ""}`,
    ],
    [bi("Pool liquidity (in-range L)", "풀 유동성(범위 내 L)"), s.liquidity === null ? "—" : compact(s.liquidity)],
    [
      bi("Quoted out, and its impact", "예상 수령량과 가격 영향"),
      s.quoteOut === null || pool === null
        ? "—"
        : `${formatUnits(s.quoteOut, pool.decimals, 6)} ${pool.symbol}${s.impactBps === null ? "" : ` · ${s.impactBps} bp`}`,
    ],
    [
      bi("Gas, valued in the quote", "가스 비용(기준 통화)"),
      s.gasCostQuote === null ? "—" : `${formatUnits(s.gasCostQuote, one.quoteDecimals, 4)} ${one.quoteSymbol}`,
    ],
    [
      bi("Token check", "토큰 검사"),
      s.tokenCertified === null
        ? "—"
        : s.tokenCertified
          ? lang === "en"
            ? "certified"
            : "통과"
          : lang === "en"
            ? "not certified"
            : "미통과",
    ],
    [
      bi("Simulation", "시뮬레이션"),
      s.simulation === null
        ? "—"
        : `${s.simulation.passed ? (lang === "en" ? "passed" : "통과") : lang === "en" ? "refused" : "거절"} · ${s.simulation.stage.toLowerCase()}${
            s.simulation.minOut === null || pool === null
              ? ""
              : ` · ${lang === "en" ? "floor" : "최저"} ${formatUnits(s.simulation.minOut, pool.decimals, 6)} ${pool.symbol}`
          }`,
    ],
  ];
  return (
    <table className="saw">
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k.en}>
            <th scope="row">{k[lang]}</th>
            <td className="dm-figure">{v}</td>
          </tr>
        ))}
      </tbody>
      <caption className="dm-source">
        {lang === "en" ? "record entry" : "기록 항목"} #{s.entry}
      </caption>
    </table>
  );
}

function Gates({ r, lang }: { r: Ruling; lang: Lang }) {
  return (
    <ol className="gates">
      {r.verdicts.map((v) => (
        <li key={v.gate} className={`gate ${v.status.toLowerCase()}${r.bindingGate === v.gate ? " binding" : ""}`}>
          <span className="dm-figure">{v.gate}</span>
          <strong>{GATES[v.gate]?.[lang] ?? v.name}</strong>
          <span className="gate-status">{STATUS[v.status]?.[lang] ?? v.status}</span>
          <span className="gate-reason" lang="en">
            {v.reason}
          </span>
        </li>
      ))}
    </ol>
  );
}

/**
 * Where a visitor's verifier reads the record's anchors: this chain's public RPC (never the server's own, which may be
 * private; in paper mode, the local copy the record lives on), the vault, and the block it was deployed in (found once per process and shared with the proof screens).
 * When the chain cannot be asked just now the command is published without them, and the verifier then says plainly
 * that it did not check whose record it is.
 */
async function anchorSource(l: ReturnType<typeof live>): Promise<AnchorSource | undefined> {
  // paper mode's chain is the local copy it runs on: its record is anchored there, not on the public chain
  const paper = (await readMode(l.client).catch(() => null)) === "paper";
  const rpc = paper ? l.config.rpcUrl : CHAINS[l.config.chainId]?.rpc;
  if (rpc === undefined) return undefined;
  try {
    const fromBlock = await birthBlock(l.client, l.config.vault, await l.client.getBlockNumber());
    return { rpc, vault: l.config.vault, fromBlock };
  } catch {
    return undefined;
  }
}

function RecordParts({
  r,
  one,
  lang,
  anchors,
}: {
  r: DecisionRecord;
  one: OneDecision;
  lang: Lang;
  anchors: AnchorSource | undefined;
}) {
  const pool = poolOf(one);
  const ruling = r.traded ?? r.committed;
  const anchor = one.anchors.find((a) => a.fromRecord <= r.entry && r.entry <= a.toRecord) ?? null;
  const bookAt = explorerAddress(one.chainId, one.book);
  return (
    <>
      {ruling?.snapshot ? (
        <section className="card" aria-labelledby="saw-title">
          <h2 id="saw-title" className="controls-title">
            {T.saw[lang]}
          </h2>
          <SawTable s={ruling.snapshot} one={one} lang={lang} />
        </section>
      ) : null}

      {ruling === null ? null : (
        <section className="card" aria-labelledby="ruling-title">
          <h2 id="ruling-title" className="controls-title">
            {T.ruling[lang]}
          </h2>
          <p>
            {ruling.refused
              ? lang === "en"
                ? `Refused at gate ${ruling.bindingGate ?? "?"}.`
                : `관문 ${ruling.bindingGate ?? "?"}에서 거절.`
              : lang === "en"
                ? `Every gate allowed it. ${r.traded !== null && r.committed !== null && r.traded.entry !== r.committed.entry ? `The decision was committed on ruling #${r.committed.entry}; the swap was ruled again at the moment of trading, on ruling #${r.traded.entry}, with the vault's own check.` : ""}`
                : `모든 관문이 허용했습니다. ${r.traded !== null && r.committed !== null && r.traded.entry !== r.committed.entry ? `결정은 판정 #${r.committed.entry}로 약속되었고, 스왑은 거래 순간 금고의 검사와 함께 판정 #${r.traded.entry}로 다시 판정되었습니다.` : ""}`}{" "}
            <span className="dm-source">({T.kernelWords[lang]})</span>
          </p>
          <Gates r={ruling} lang={lang} />
          <div className="dm-source replay">
            <p>
              {lang === "en" ? "Rule it again yourself: download " : "직접 다시 판정하기: "}
              <a href="/api/record" download={RECORD_FILE}>
                {lang === "en" ? "the agent's record" : "에이전트의 기록"}
              </a>
              {lang === "en"
                ? anchors === undefined
                  ? ", then, in a copy of Daruma's repository, check its signatures and replay this ruling:"
                  : ", then, in a copy of Daruma's repository, check its signatures against the anchors this vault holds on HSK Chain, and replay this ruling:"
                : anchors === undefined
                  ? "을 내려받은 뒤, 다루마 저장소 사본에서 서명을 확인하고 이 판정을 다시 실행하세요:"
                  : "을 내려받은 뒤, 다루마 저장소 사본에서 이 금고가 HSK Chain에 남긴 앵커와 서명을 대조하고 이 판정을 다시 실행하세요:"}
            </p>
            <code className="dm-command">{verifyRecordCommand(anchors)}</code>
            <code className="dm-command">{replayCommand(ruling.entry)}</code>
          </div>
        </section>
      )}

      {r.trade === null || pool === null ? null : (
        <section className="card" aria-labelledby="plan-title">
          <h2 id="plan-title" className="controls-title">
            {T.plan[lang]}
          </h2>
          <dl className="plan">
            <dt>{lang === "en" ? "Pays in" : "지불"}</dt>
            <dd className="dm-figure">
              {formatUnits(r.trade.amountIn, r.trade.buy ? one.quoteDecimals : pool.decimals, 4)}{" "}
              {r.trade.buy ? one.quoteSymbol : pool.symbol}
            </dd>
            <dt>{lang === "en" ? "At least" : "최소 수령"}</dt>
            <dd className="dm-figure">
              {formatUnits(r.trade.minOut, r.trade.buy ? pool.decimals : one.quoteDecimals, 6)}{" "}
              {r.trade.buy ? pool.symbol : one.quoteSymbol}
            </dd>
            <dt>{lang === "en" ? "Deadline" : "기한"}</dt>
            <dd className="dm-figure">{utc(r.trade.deadline)}</dd>
            <dt>{lang === "en" ? "Execution hash" : "실행 해시"}</dt>
            <dd>
              <code>{r.executionHash}</code>
            </dd>
          </dl>
        </section>
      )}

      {r.sent.length === 0 ? null : (
        <section className="card" aria-labelledby="sent-title">
          <h2 id="sent-title" className="controls-title">
            {T.sent[lang]}
          </h2>
          <ul className="sent">
            {r.sent
              .filter((s) => s.label !== "other")
              .map((s) => (
                <li key={s.tx}>
                  <strong>{s.label}</strong> · {s.block === null ? "—" : blockText(s.block, lang)} ·{" "}
                  {s.paidWei === null ? "—" : `${lang === "en" ? "gas" : "가스"} ${gas(s.paidWei)}`} ·{" "}
                  {s.final ? (lang === "en" ? "final" : "최종") : lang === "en" ? "included" : "포함됨"} ·{" "}
                  <TxLink tx={s.tx} one={one} label={lang === "en" ? "explorer" : "탐색기"} />
                </li>
              ))}
          </ul>
        </section>
      )}

      {r.fill === null || pool === null ? null : (
        <section className="card" aria-labelledby="turned-title">
          <h2 id="turned-title" className="controls-title">
            {T.turned[lang]}
          </h2>
          <p>
            {lang === "en"
              ? `Paid ${formatUnits(r.fill.amountIn, r.trade?.buy === false ? pool.decimals : one.quoteDecimals, 4)} ${r.trade?.buy === false ? pool.symbol : one.quoteSymbol}, received ${formatUnits(r.fill.amountOut, r.trade?.buy === false ? one.quoteDecimals : pool.decimals, 6)} ${r.trade?.buy === false ? one.quoteSymbol : pool.symbol}.`
              : `${formatUnits(r.fill.amountIn, r.trade?.buy === false ? pool.decimals : one.quoteDecimals, 4)} ${r.trade?.buy === false ? pool.symbol : one.quoteSymbol}를 내고 ${formatUnits(r.fill.amountOut, r.trade?.buy === false ? one.quoteDecimals : pool.decimals, 6)} ${r.trade?.buy === false ? one.quoteSymbol : pool.symbol}를 받았습니다.`}{" "}
            {r.fill.agrees
              ? lang === "en"
                ? "The vault's balances, its Traded event and the token transfers all agree."
                : "금고 잔고, Traded 이벤트, 토큰 이동이 모두 일치합니다."
              : lang === "en"
                ? "The balances, the Traded event and the transfers do not all agree; see the record."
                : "잔고, Traded 이벤트, 이동이 모두 일치하지는 않습니다. 기록을 보세요."}
          </p>
          {r.trade !== null && r.fill.amountOut >= r.trade.minOut ? (
            <p className="dm-source">
              {lang === "en"
                ? `Above the floor the vault set (${formatUnits(r.trade.minOut, pool.decimals, 6)} ${pool.symbol}).`
                : `금고가 정한 최저선(${formatUnits(r.trade.minOut, pool.decimals, 6)} ${pool.symbol}) 이상.`}
            </p>
          ) : null}
          {r.markouts === null ? null : (
            <>
              <h3 id="marked-title" className="dm-subtitle">
                {T.marked[lang]}
              </h3>
              <p className="dm-source">
                {lang === "en"
                  ? `What the fill was worth after it, against ${r.markouts.reference === TESTNET_REFERENCE ? "the testnet pool's own hour average (not a world price)" : r.markouts.reference}, in basis points of what it paid. Entry #${r.markouts.entry}.`
                  : `체결 후 그 가치를 ${r.markouts.reference === TESTNET_REFERENCE ? "테스트넷 풀 자체의 1시간 평균(세계 가격 아님)" : r.markouts.reference} 기준으로, 지불한 금액 대비 bp로 표시합니다. 항목 #${r.markouts.entry}.`}
              </p>
              <dl className="plan" aria-labelledby="marked-title">
                {r.markouts.marks.map((m) => (
                  <div key={m.at} className="plan-row">
                    <dt>
                      {m.at === "horizon"
                        ? lang === "en"
                          ? `horizon (${m.afterS} s)`
                          : `기한 (${m.afterS}초)`
                        : lang === "en"
                          ? `after ${m.afterS} s`
                          : `${m.afterS}초 후`}
                    </dt>
                    <dd className="dm-figure">
                      {m.bps === null
                        ? lang === "en"
                          ? `no reading: ${m.why}`
                          : `측정 없음: ${m.why}`
                        : `${m.bps} bps`}
                      {m.lateS > 0 ? (lang === "en" ? ` (read ${m.lateS} s late)` : ` (${m.lateS}초 늦게 측정)`) : ""}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </section>
      )}

      <section className="card" aria-labelledby="footer-title">
        <h2 id="footer-title" className="controls-title">
          {T.footer[lang]}
        </h2>
        <p>
          {lang === "en" ? "Entries" : "항목"} {r.entries.map((n) => `#${n}`).join(", ")}.{" "}
          {anchor === null
            ? lang === "en"
              ? "No anchor on HSK Chain covers the decision's entry yet."
              : "아직 HSK Chain의 어떤 앵커도 이 결정의 항목을 덮지 않습니다."
            : lang === "en"
              ? `Anchor ${anchor.index} on HSK Chain covers entries ${anchor.fromRecord} to ${anchor.toRecord}.`
              : `HSK Chain의 앵커 ${anchor.index}가 항목 ${anchor.fromRecord}부터 ${anchor.toRecord}까지 덮습니다.`}{" "}
          {anchor === null ? null : <TxLink tx={anchor.tx} one={one} label={lang === "en" ? "anchor" : "앵커"} />}
        </p>
        {anchor === null ? null : (
          <p className="dm-source">
            {lang === "en" ? "root" : "루트"} <code>{anchor.root}</code>
          </p>
        )}
        <p className="dm-source">
          {lang === "en" ? "Decision book" : "결정 장부"}{" "}
          {bookAt === null ? (
            <code>{one.book}</code>
          ) : (
            <a href={bookAt} target="_blank" rel="noopener noreferrer">
              <code>{one.book}</code>
            </a>
          )}{" "}
          · {lang === "en" ? "read at" : "읽은 블록"} {one.block.toLocaleString("en-US")}
        </p>
      </section>
    </>
  );
}
