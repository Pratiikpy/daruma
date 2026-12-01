// Proof (PRODUCT 4.7; PRD V2', V9, V4', V10, V11): the record a stranger can check without trusting anything here. Every
// decision from the book with its commitment, its revealed note, its settlement on two prices and its transactions; the
// calibration that sets how large a trade the vault allows; the heartbeat and the oldest decision still open. Read
// from the chain at the latest block; nothing is asked of a wallet.
import "../limits/limits.css";
import "../desk/desk.css";
import "./proof.css";
import Link from "next/link";
import { mascotSvg, type MascotState } from "@daruma/brand";
import { CHAINS, explorerAddress, explorerTx } from "../../lib/chains";
import { VerifyPanel } from "../../client/proof/VerifyPanel";
import { AttackPanel } from "../../client/proof/AttackPanel";
import { SayPanel } from "../../client/proof/SayPanel";
import { ArbSection } from "./ArbSection";
import { TwinSection } from "./TwinSection";
import { GasSection } from "./GasSection";
import { readForkGas, readGasCosts, type GasCosts } from "../../server/gasCost";
import { readArbitrages } from "../../server/arbitrages";
import { busyLine } from "../../lib/busy";
import { evidenceDir, readTwin } from "../../server/desk";
import type { Lang, Theme } from "../../lib/i18n";
import {
  calibrationLines,
  livenessLines,
  noteSentence,
  outcomeLines,
  rightCount,
  SKILL_SAMPLE,
  tierLine,
  UNREVEALED,
} from "../../lib/proof";
import { live } from "../../server/live";
import { readMode } from "../../server/nodeMode";
import { readPrefs } from "../../server/prefs";
import { readProof, type DecisionFacts, type ProofFacts } from "../../server/proof";
import { recordPublished } from "../../server/record";
import { readTag, type Mode } from "../../lib/mode";
import { PendingRead } from "../../client/PendingRead";

export const dynamic = "force-dynamic";

const T = {
  title: { en: "Proof", ko: "증명" },
  lead: {
    en: "Check everything yourself. Every decision is committed on HSK Chain before its trade, revealed after it, and settled against prices anyone can read. No account needed.",
    ko: "모든 것을 직접 확인하세요. 모든 결정은 거래 전에 HSK Chain에 약속되고, 거래 후 공개되며, 누구나 읽을 수 있는 가격으로 정산됩니다. 계정이 필요 없습니다.",
  },
  made: { en: "Decisions made", ko: "내린 결정" },
  settled: { en: "Decisions settled", ko: "정산된 결정" },
  right: { en: "How often it leaned right", ko: "맞는 쪽으로 기운 횟수" },
  heartbeat: { en: "Heartbeat", ko: "생존 신호" },
  calibration: { en: "Is it any good?", ko: "잘하고 있나?" },
  record: { en: "Every decision", ko: "모든 결정" },
  empty: {
    en: "The book holds no decisions yet. The agent commits one before every trade and every refusal; the first will appear here with the block it was committed in.",
    ko: "장부에 아직 결정이 없습니다. 에이전트는 모든 거래와 거절 전에 결정을 약속하며, 첫 결정은 약속된 블록과 함께 여기에 나타납니다.",
  },
  failed: {
    en: "Could not read the decision book from HSK Chain. The last reading is shown, as of block {block}.",
    ko: "HSK Chain에서 결정 장부를 읽지 못했습니다. 블록 {block} 기준의 마지막 내용을 보여 줍니다.",
  },
  none: {
    en: "Could not read the decision book from HSK Chain, and there is nothing read before to show.",
    ko: "HSK Chain에서 결정 장부를 읽지 못했고 이전에 읽은 내용도 없습니다.",
  },
  retry: { en: "Read again", ko: "다시 읽기" },
  status: {
    committed: { en: "Committed: one eye painted", ko: "약속됨: 한쪽 눈" },
    revealed: { en: "Revealed, waiting to settle", ko: "공개됨, 정산 대기" },
    settled: { en: "Settled: both eyes painted", ko: "정산됨: 두 눈" },
    unrevealed: { en: "Never revealed", ko: "공개되지 않음" },
  },
  sealed: {
    en: "Sealed: only its hash is on chain until the agent reveals it.",
    ko: "봉인됨: 에이전트가 공개할 때까지 해시만 체인에 있습니다.",
  },
  said: { en: "What the agent wrote", ko: "에이전트가 쓴 문장" },
  tx: {
    commit: { en: "commit", ko: "약속" },
    reveal: { en: "reveal", ko: "공개" },
    swap: { en: "swap", ko: "스왑" },
    settle: { en: "settle", ko: "정산" },
  },
  earlier: {
    en: "committed in block {c}, swapped in block {s}: the commitment came first",
    ko: "블록 {c}에서 약속, 블록 {s}에서 스왑: 약속이 먼저",
  },
  book: { en: "Decision book", ko: "결정 장부" },
  shown: { en: "The newest {n} of {all} decisions are listed.", ko: "결정 {all}건 중 최근 {n}건을 보여 줍니다." },
} as const;

const FACE: Readonly<Record<DecisionFacts["status"], MascotState>> = {
  committed: "committed",
  revealed: "committed",
  settled: "settled",
  unrevealed: "settled",
};

export default async function ProofPage() {
  const { lang, theme } = await readPrefs();
  const l = live();
  const [r, twin, mode, fork] = await Promise.all([
    readProof(l.client, l.config.vault),
    readTwin(evidenceDir()),
    readMode(l.client).catch(() => null),
    readForkGas(evidenceDir()),
  ]);
  const facts = r.ok ? r.facts : r.last;
  const gas: { costs: GasCosts | null; why: string | null } =
    facts === null
      ? { costs: null, why: null }
      : await readGasCosts(l.client, facts.chainId, facts.vault, facts.decisions).then(
          (costs) => ({ costs, why: null }),
          (e: unknown) => ({ costs: null, why: e instanceof Error ? (e.message.split("\n")[0] ?? null) : null }),
        );
  const executor = l.config.arb;
  const arb =
    facts === null || executor === null
      ? { arbs: null, why: null }
      : await readArbitrages(l.client, l.config.vault, executor, facts.block).then(
          (arbs) => ({ arbs, why: null }),
          (e: unknown) => ({ arbs: null, why: e instanceof Error ? (e.message.split("\n")[0] ?? null) : null }),
        );
  return (
    <main className="shell limits desk proof">
      <header className="page-head">
        <span
          className="page-mascot"
          aria-hidden="true"
          // the brand kit draws the mascot as SVG from fixed shapes; nothing in it comes from outside
          dangerouslySetInnerHTML={{ __html: mascotSvg({ state: "settled", size: 64, lang, theme, decorative: true }) }}
        />
        <div>
          <h1 className="dm-display">{T.title[lang]}</h1>
          <p className="lead">{T.lead[lang]}</p>
        </div>
      </header>
      {mode === null ? (
        <p className="paper-note" role="note" data-testid="proof-mode-unknown">
          {lang === "en"
            ? "The node did not say whether it is HSK Chain or paper mode's copy just now, so this record is not labelled either way. Reload to ask again."
            : "노드가 지금 HSK Chain인지 모의 모드의 복사본인지 답하지 않아, 이 기록은 어느 쪽으로도 표시되지 않습니다. 다시 불러와 물어보세요."}
        </p>
      ) : null}
      {mode === "paper" ? (
        <p className="paper-note" role="note" data-testid="proof-paper">
          {lang === "en"
            ? "This record is paper: every decision, ruling and transaction below happened on a copy of HSK Chain mainnet, not on mainnet. It verifies the same way, and proves the same code; it proves nothing about real money."
            : "이 기록은 모의입니다: 아래의 모든 결정, 판정, 거래는 HSK Chain 메인넷이 아닌 복사본에서 일어났습니다. 같은 방법으로 검증되고 같은 코드를 증명하지만, 실제 돈에 대해서는 아무것도 증명하지 않습니다."}
        </p>
      ) : null}
      {!r.ok && r.pending && facts === null ? (
        <PendingRead what={{ en: "the decision book", ko: "결정 장부" }} lang={lang} />
      ) : r.ok ? null : (
        <p className="banner refuse" role="alert">
          {facts === null ? T.none[lang] : T.failed[lang].replace("{block}", facts.block.toLocaleString("en-US"))}{" "}
          {r.busyUntil === null ? null : <>{busyLine(r.busyUntil, lang)} </>}
          <Link href="/proof" prefetch={false}>
            {T.retry[lang]}
          </Link>
        </p>
      )}
      {facts === null ? null : <Record facts={facts} lang={lang} theme={theme} now={facts.blockTime} mode={mode} />}
      {facts === null ? null : (
        <ArbSection
          chainId={facts.chainId}
          executor={executor}
          arbs={arb.arbs}
          why={arb.why}
          quoteSymbol={facts.quoteSymbol}
          quoteDecimals={facts.quoteDecimals}
          lang={lang}
        />
      )}
      {facts === null ? null : (
        <GasSection
          costs={gas.costs}
          why={gas.why}
          fork={fork}
          source={
            CHAINS[facts.chainId] === undefined
              ? null
              : {
                  // paper mode's chain is the local copy it runs on; a live deployment names the public RPC, never
                  // the server's own
                  rpc: mode === "paper" ? l.config.rpcUrl : (CHAINS[facts.chainId]?.rpc ?? ""),
                  vault: facts.vault,
                  fromBlock: facts.fromBlock,
                }
          }
          quoteSymbol={facts.quoteSymbol}
          quoteDecimals={facts.quoteDecimals}
          lang={lang}
        />
      )}
      <TwinSection view={twin.view} why={twin.why} lang={lang} />
    </main>
  );
}

function Record({
  facts,
  lang,
  theme,
  now,
  mode,
}: {
  facts: ProofFacts;
  lang: Lang;
  theme: Theme;
  now: number;
  mode: Mode | null;
}) {
  const { right, called } = rightCount(facts.decisions);
  const [beat, open] = livenessLines(facts, now, lang);
  const bookAt = explorerAddress(facts.chainId, facts.book);
  return (
    <>
      <ul
        className="tiles desk-tiles proof-tiles"
        aria-label={lang === "en" ? "The record in four figures" : "네 가지 수치"}
      >
        <li className="tile">
          <span className="dm-source">{T.made[lang]}</span>
          <span className="dm-figure big">{facts.count.toLocaleString("en-US")}</span>
          <span className="dm-source">
            {lang === "en"
              ? `${facts.trades} ${facts.trades === 1 ? "trade" : "trades"} · ${facts.refusals} ${facts.refusals === 1 ? "refusal" : "refusals"}`
              : `거래 ${facts.trades} · 거절 ${facts.refusals}`}
          </span>
        </li>
        <li className="tile">
          <span className="dm-source">{T.settled[lang]}</span>
          <span className="dm-figure big">
            {facts.settledTotal.toLocaleString("en-US")} {lang === "en" ? "of" : "/"}{" "}
            {facts.count.toLocaleString("en-US")}
          </span>
          <span className="dm-source">
            {facts.count === facts.settledTotal
              ? lang === "en"
                ? "none waiting"
                : "대기 없음"
              : lang === "en"
                ? `${facts.count - facts.settledTotal} still to settle`
                : `${facts.count - facts.settledTotal}건 정산 대기`}
          </span>
        </li>
        <li className="tile">
          <span className="dm-source">{T.right[lang]}</span>
          <span className="dm-figure big">
            {called === 0 ? "—" : `${right} ${lang === "en" ? "of" : "/"} ${called}`}
          </span>
          <span className="dm-source">
            {facts.settledTotal < SKILL_SAMPLE
              ? lang === "en"
                ? "too few to tell skill from luck"
                : "실력과 운을 가리기엔 너무 적음"
              : lang === "en"
                ? "settled, on the pool's average"
                : "정산됨, 풀 평균 기준"}
          </span>
        </li>
        <li className="tile">
          <span className="dm-source">{T.heartbeat[lang]}</span>
          <span className="dm-figure">{beat}</span>
          <span className="dm-source">{open}</span>
        </li>
      </ul>

      <VerifyPanel
        lang={lang}
        chainId={facts.chainId}
        book={facts.book}
        fromBlock={facts.fromBlock.toString()}
        publicRpc={CHAINS[facts.chainId]?.rpc ?? ""}
        paper={mode !== "live"}
        recordKey={process.env.DARUMA_RECORD_KEY ?? null}
        published={recordPublished()}
      />

      <AttackPanel
        lang={lang}
        chainId={facts.chainId}
        vault={facts.vault}
        publicRpc={CHAINS[facts.chainId]?.rpc ?? ""}
        paper={mode !== "live"}
      />

      <SayPanel lang={lang} />

      <section className="card" aria-labelledby="cal-title">
        <h2 id="cal-title" className="controls-title">
          {T.calibration[lang]}
        </h2>
        {calibrationLines(facts, lang).map((line) => (
          <p key={line}>{line}</p>
        ))}
        <p>{tierLine(facts, lang)}</p>
        <p className="dm-source">
          {lang === "en" ? "Tiers" : "등급"}:{" "}
          {facts.tierBrierBps
            .map(
              (b, i) =>
                `${lang === "en" ? "score" : "점수"} ≤ ${(b / 10_000).toFixed(4)} → ${((facts.tierSizeBps[i] ?? 0) / 100).toFixed(0)}%`,
            )
            .join(" · ")}{" "}
          · {readTag(mode, lang)} · {lang === "en" ? "block" : "블록"} {facts.block.toLocaleString("en-US")}
        </p>
      </section>

      <section className="card" aria-labelledby="record-title">
        <h2 id="record-title" className="controls-title">
          {T.record[lang]}
        </h2>
        {facts.decisions.length === 0 ? (
          <p className="empty">{T.empty[lang]}</p>
        ) : (
          <ol className="proof-decisions">
            {facts.decisions.map((d) => (
              <Decision key={d.id} d={d} facts={facts} lang={lang} theme={theme} />
            ))}
          </ol>
        )}
        {facts.count > facts.decisions.length ? (
          <p className="dm-source">
            {T.shown[lang]
              .replace("{n}", String(facts.decisions.length))
              .replace("{all}", facts.count.toLocaleString("en-US"))}
          </p>
        ) : null}
        <p className="dm-source">
          {T.book[lang]}:{" "}
          {bookAt === null ? (
            <code>{facts.book}</code>
          ) : (
            <a href={bookAt} target="_blank" rel="noopener noreferrer">
              <code>{facts.book}</code>
            </a>
          )}
        </p>
      </section>
    </>
  );
}

function Decision({ d, facts, lang, theme }: { d: DecisionFacts; facts: ProofFacts; lang: Lang; theme: Theme }) {
  const pool = d.note === null ? null : (facts.pools[d.note.pool] ?? null);
  const quote = { symbol: facts.quoteSymbol, decimals: facts.quoteDecimals };
  const links = (["commit", "reveal", "swap", "settle"] as const).flatMap((k) => {
    const h = d.tx[k];
    const at = h === null ? null : explorerTx(facts.chainId, h);
    return h === null || at === null ? [] : [{ k, at }];
  });
  return (
    <li className="proof-decision">
      <span
        className="decision-eyes"
        aria-hidden="true"
        dangerouslySetInnerHTML={{
          __html: mascotSvg({ state: FACE[d.status], size: 40, lang, theme, decorative: true }),
        }}
      />
      <div className="decision-body">
        <p className="proof-decision-head">
          <Link href={`/proof/decision/${d.id}`} prefetch={false} className="dm-figure">
            #{d.id}
          </Link>{" "}
          <strong>{T.status[d.status][lang]}</strong>
        </p>
        {d.note !== null && pool !== null ? (
          <p>{noteSentence(d.note, pool, quote, d.committedAt, lang)}</p>
        ) : d.status === "unrevealed" ? (
          <p className="refuse">{UNREVEALED[lang]}</p>
        ) : (
          <p className="muted">{T.sealed[lang]}</p>
        )}
        {d.text === null ? null : (
          <blockquote className="said">
            <span className="dm-source">{T.said[lang]}</span> {d.text}
          </blockquote>
        )}
        {d.settled === null || d.status === "unrevealed" ? null : (
          <ul className="outcome">
            {outcomeLines(d.settled, pool, facts.quoteDecimals, facts.quoteSymbol, lang).map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        <p className="dm-source">
          {d.swapBlock === null
            ? `${lang === "en" ? "committed in block" : "약속 블록"} ${d.commitBlock.toLocaleString("en-US")}`
            : T.earlier[lang]
                .replace("{c}", d.commitBlock.toLocaleString("en-US"))
                .replace("{s}", d.swapBlock.toLocaleString("en-US"))}
          {links.map((x) => (
            <span key={x.k}>
              {" · "}
              <a href={x.at} target="_blank" rel="noopener noreferrer">
                {T.tx[x.k][lang]} ↗
              </a>
            </span>
          ))}
        </p>
      </div>
    </li>
  );
}
