"use client";
/**
 * Try to break it (PRD V7, V7'; PRODUCT 4.7 item 6). Each button asks the real vault, at the latest block, from the
 * visitor's browser: one `eth_call` with the overrides its scenario needs, no wallet, no gas. The answer is the
 * contract's own revert, in plain words, with its name.
 */
import { useRef, useState } from "react";
import type { Address } from "viem";
import { readTarget, runScenarios, SCENARIOS, type Outcome, type Scenario, type Target } from "../../lib/attacks";
import type { Bilingual, Lang } from "../../lib/i18n";
import { Aborted, PacedRpc, type Wait } from "../../lib/verify/rpc";
import { defaultChoice, RpcPicker, rpcUrl, type Choice } from "./RpcPicker";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const T = {
  title: bi("Try to break it", "깨뜨려 보기"),
  lead: bi(
    "Each button asks the real vault, at the latest block, from your browser: no wallet, no gas. Every trade below starts from the same pretended baseline, a decision committed in the block before and revealed, and a fresh world price, and then changes one thing.",
    "각 버튼은 최신 블록의 실제 금고에 브라우저에서 직접 묻습니다. 지갑도 가스도 필요 없습니다. 아래 거래는 모두 같은 가정에서 시작합니다(직전 블록에 약속하고 공개한 결정, 최신 시장 가격). 그리고 한 가지만 바꿉니다.",
  ),
  where: bi("Where to read HSK Chain", "HSK Chain을 읽을 곳"),
  all: bi("Run all eleven", "열한 가지 모두 실행"),
  run: bi("Run", "실행"),
  pretends: bi("Pretends", "가정"),
  allowed: bi("✓ Allowed: the vault would accept it.", "✓ 허용: 금고가 받아들입니다."),
  reading: bi("Asking the vault…", "금고에 묻는 중…"),
} as const;

type Row = { readonly o: Outcome } | { readonly error: string };

export function AttackPanel({
  lang,
  chainId,
  vault,
  publicRpc,
  paper = false,
}: {
  lang: Lang;
  chainId: number;
  vault: Address;
  publicRpc: string;
  /** Paper mode's copy: the browser reads through this site's relay by default. */
  paper?: boolean;
}) {
  const [choice, setChoice] = useState<Choice>(defaultChoice(paper));
  const [own, setOwn] = useState("");
  const [rows, setRows] = useState<Readonly<Record<string, Row>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [wait, setWait] = useState<Wait | null>(null);
  const [block, setBlock] = useState<bigint | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const rpcRef = useRef<PacedRpc | null>(null);

  async function run(which: readonly Scenario[], label: string) {
    const url = rpcUrl(choice, publicRpc, own);
    if (url === null) {
      setFailure(
        lang === "en" ? "Write an http(s) address for your own RPC." : "직접 지정할 RPC의 http(s) 주소를 쓰세요.",
      );
      return;
    }
    rpcRef.current?.abort();
    const rpc = new PacedRpc(url, "post", setWait);
    rpcRef.current = rpc;
    setBusy(label);
    setFailure(null);
    try {
      const target: Target = await readTarget(rpc, chainId, vault);
      // a scenario that cannot be set up here (no other pool for the pair) says so instead of running
      const runnable = which.filter((s) => s.id !== "unlisted" || target.unlisted !== null);
      const outcomes = await runScenarios(rpc, target, runnable);
      const next: Record<string, Row> = {};
      for (const o of outcomes) next[o.id] = { o };
      for (const s of which.filter((x) => !runnable.includes(x)))
        next[s.id] = {
          error:
            lang === "en"
              ? "The factory has no other pool for this pair, so there is no unlisted pool to try."
              : "팩토리에 이 쌍의 다른 풀이 없어 시험할 미등록 풀이 없습니다.",
        };
      setRows((r) => ({ ...r, ...next }));
      setBlock(target.head);
    } catch (e) {
      if (!(e instanceof Aborted)) setFailure((e as Error).message);
    } finally {
      setBusy(null);
      setWait(null);
    }
  }

  return (
    <section className="card attack" aria-labelledby="attack-title">
      <h2 id="attack-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p>{T.lead[lang]}</p>
      <RpcPicker
        lang={lang}
        name="rpc-attack"
        legend={T.where[lang]}
        publicRpc={publicRpc}
        paper={paper}
        choice={choice}
        own={own}
        onChoice={setChoice}
        onOwn={setOwn}
      />
      <div className="verify-actions">
        <button type="button" className="primary" disabled={busy !== null} onClick={() => void run(SCENARIOS, "all")}>
          {T.all[lang]}
        </button>
        <span className="dm-source" aria-live="polite">
          {busy !== null
            ? wait === null
              ? T.reading[lang]
              : lang === "en"
                ? `The RPC asked for a pause of ${wait.seconds} s; waiting.`
                : `RPC가 ${wait.seconds}초 쉬라고 해 기다리는 중.`
            : block === null
              ? ""
              : `${lang === "en" ? "read at block" : "읽은 블록"} ${block.toLocaleString("en-US")}`}
        </span>
      </div>
      {failure === null ? null : <p className="banner refuse">{failure}</p>}
      <ol className="attacks">
        {SCENARIOS.map((s) => {
          const row = rows[s.id];
          return (
            <li key={s.id} className="attack-row">
              <div className="attack-head">
                <button type="button" disabled={busy !== null} onClick={() => void run([s], s.id)}>
                  {s.title[lang]}
                </button>
              </div>
              <p className="dm-source">
                {T.pretends[lang]}: {s.pretends[lang]}
              </p>
              <Result s={s} row={row} lang={lang} />
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Result({ s, row, lang }: { s: Scenario; row: Row | undefined; lang: Lang }) {
  if (row === undefined) return null;
  if ("error" in row) return <p className="attack-result muted">{row.error}</p>;
  const { o } = row;
  if (o.passed)
    return (
      <p className={`attack-result ${o.asExpected ? "allow" : "refuse"}`} role="status">
        {T.allowed[lang]}{" "}
        {o.asExpected
          ? lang === "en"
            ? "As it must: the baseline alone refuses nothing."
            : "당연한 결과: 기준 상태만으로는 아무것도 거절되지 않습니다."
          : lang === "en"
            ? `It should have been refused by ${s.expect}.`
            : `${s.expect}로 거절되어야 했습니다.`}
      </p>
    );
  return (
    <p className={`attack-result ${o.asExpected ? "refused" : "refuse"}`} role="status">
      <strong>{lang === "en" ? "✕ Refused." : "✕ 거절됨."}</strong> {o.said?.[lang]} <code>{o.error ?? "?"}</code>
      {o.asExpected
        ? null
        : lang === "en"
          ? ` (the rule this tests is ${s.expect ?? "none"}.)`
          : ` (이 시험의 규칙은 ${s.expect ?? "없음"}입니다.)`}
    </p>
  );
}
