"use client";
/**
 * Verify in my browser (PRD V5, V5a; PRODUCT 4.7 items 2 and 3). The record is fetched from this site or opened from a
 * file; every hash and signature is recomputed here, and the book's anchors are read from the RPC the visitor picks.
 * Waits the RPC asks for are shown as they happen, and another RPC can be chosen at any moment.
 */
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { Address } from "viem";
import type { Bilingual, Lang } from "../../lib/i18n";
import { Aborted, PacedRpc, type Wait } from "../../lib/verify/rpc";
import { locate, tamperPoint, verifyInBrowser, type Outcome } from "../../lib/verify/run";
import { tamper } from "@daruma/verify";

type Choice = "public" | "relay" | "own";

interface Loaded {
  readonly text: string;
  readonly from: string;
  readonly entries: number;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const T = {
  title: bi("Verify the whole record", "기록 전체 검증"),
  lead: bi(
    "Your browser recomputes every hash and signature, then checks the anchors on HSK Chain. Once you hold the record, nothing here relies on this site.",
    "브라우저가 모든 해시와 서명을 다시 계산한 뒤 HSK Chain의 앵커와 대조합니다. 기록을 받은 뒤에는 이 사이트에 의존하지 않습니다.",
  ),
  step1: bi("1. The record", "1. 기록"),
  fetch: bi("Fetch it from this site", "이 사이트에서 가져오기"),
  open: bi("Open a record file", "기록 파일 열기"),
  download: bi("Download a copy", "사본 내려받기"),
  none: bi(
    "This site does not publish the agent's record; open a file you hold.",
    "이 사이트는 에이전트 기록을 공개하지 않습니다. 가진 파일을 여세요.",
  ),
  step2: bi("2. Where to read HSK Chain", "2. HSK Chain을 읽을 곳"),
  publicRpc: bi("The public RPC", "공개 RPC"),
  relay: bi("Daruma's relay (this site)", "다루마 중계(이 사이트)"),
  own: bi("Your own RPC", "직접 지정한 RPC"),
  relayNote: bi(
    "The relay is ours: choose it when the public RPC refuses your network, not when you want to trust nothing here.",
    "중계는 저희 것입니다. 공개 RPC가 거절할 때 쓰고, 이곳을 전혀 믿지 않으려면 쓰지 마세요.",
  ),
  verify: bi("Verify in my browser", "내 브라우저에서 검증"),
  tamper: bi("Tamper a byte, then verify again", "한 바이트를 바꾸고 다시 검증"),
  reading: bi("Reading the book from {rpc}: {n} requests so far.", "{rpc}에서 장부를 읽는 중: 지금까지 요청 {n}건."),
  switchTo: bi("Use Daruma's relay instead", "다루마 중계로 바꾸기"),
} as const;

function fill(s: string, v: Record<string, string | number>): string {
  return Object.entries(v).reduce((a, [k, x]) => a.replace(`{${k}}`, String(x)), s);
}

const short = (h: string): string => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);

export function VerifyPanel({
  lang,
  chainId,
  book,
  fromBlock,
  publicRpc,
  recordKey,
}: {
  lang: Lang;
  chainId: number;
  book: Address;
  fromBlock: string;
  publicRpc: string;
  recordKey: string | null;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Choice>("public");
  const [own, setOwn] = useState("");
  const [running, setRunning] = useState(false);
  const [requests, setRequests] = useState(0);
  const [wait, setWait] = useState<{ w: Wait; until: number } | null>(null);
  const [now, setNow] = useState(0);
  const [outcome, setOutcome] = useState<{ o: Outcome; tampered: { entry: number; column: number } | null } | null>(
    null,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const rpcRef = useRef<PacedRpc | null>(null);
  const runRef = useRef(0);
  // what the current run verifies, so a switch of RPC mid-run checks the same text, tampered or not
  const lastRef = useRef<{ text: string; tampered: { entry: number; column: number } | null } | null>(null);

  useEffect(() => {
    if (wait === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [wait]);

  const rpcUrl = (c: Choice): string | null =>
    c === "public" ? publicRpc : c === "relay" ? "/api/rpc" : /^https?:\/\/\S+$/.test(own.trim()) ? own.trim() : null;

  function take(text: string, from: string) {
    const entries = text.split("\n").filter((l) => l.trim().length > 0).length;
    setLoaded({ text, from, entries });
    setOutcome(null);
    setFailure(null);
  }

  async function fetchRecord() {
    setLoadError(null);
    try {
      const res = await fetch("/api/record", { cache: "no-store" });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setLoadError(j?.error?.message ?? T.none[lang]);
        return;
      }
      take(await res.text(), lang === "en" ? "this site" : "이 사이트");
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }

  async function openFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (f === undefined) return;
    take(await f.text(), f.name);
  }

  async function run(c: Choice, text: string, tampered: { entry: number; column: number } | null) {
    const url = rpcUrl(c);
    if (url === null) {
      setFailure(
        lang === "en" ? "Write an http(s) address for your own RPC." : "직접 지정할 RPC의 http(s) 주소를 쓰세요.",
      );
      return;
    }
    rpcRef.current?.abort();
    lastRef.current = { text, tampered };
    const id = ++runRef.current;
    const rpc = new PacedRpc(url, c === "relay" ? "get" : "post", (w) => {
      if (runRef.current !== id) return;
      setWait(w === null ? null : { w, until: Date.now() + w.seconds * 1_000 });
      setRequests(rpc.progress.requests);
    });
    rpcRef.current = rpc;
    setRunning(true);
    setOutcome(null);
    setFailure(null);
    setRequests(0);
    const tick = setInterval(() => runRef.current === id && setRequests(rpc.progress.requests), 300);
    try {
      const o = await verifyInBrowser(
        text,
        { chainId, book, fromBlock: BigInt(fromBlock), ...(recordKey === null ? {} : { key: recordKey }) },
        rpc,
      );
      if (runRef.current === id) setOutcome({ o, tampered });
    } catch (e) {
      if (runRef.current === id && !(e instanceof Aborted)) setFailure((e as Error).message);
    } finally {
      clearInterval(tick);
      if (runRef.current === id) {
        setRunning(false);
        setWait(null);
      }
    }
  }

  function switchTo(c: Choice) {
    setChoice(c);
    const last = lastRef.current;
    if (running && last !== null) void run(c, last.text, last.tampered);
  }

  function tamperAndVerify() {
    if (loaded === null) return;
    const at = tamperPoint(loaded.text, Math.floor(Math.random() * 1_000));
    void run(choice, tamper(loaded.text, at), locate(loaded.text, at));
  }

  const left = wait === null ? 0 : Math.max(0, Math.ceil((wait.until - now) / 1_000));
  const rpcName = choice === "public" ? publicRpc : choice === "relay" ? T.relay[lang] : own;
  return (
    <section className="card verify" aria-labelledby="verify-title">
      <h2 id="verify-title" className="controls-title">
        {T.title[lang]}
      </h2>
      <p>{T.lead[lang]}</p>

      <fieldset className="verify-step">
        <legend>{T.step1[lang]}</legend>
        <div className="verify-actions">
          <button type="button" onClick={() => void fetchRecord()}>
            {T.fetch[lang]}
          </button>
          <label className="file-button">
            {T.open[lang]}
            <input type="file" accept=".jsonl,.json,.txt,application/x-ndjson" onChange={(e) => void openFile(e)} />
          </label>
          <a href="/api/record" download className="dm-source">
            {T.download[lang]} ↓
          </a>
        </div>
        {loadError === null ? null : <p className="refuse">{loadError}</p>}
        {loaded === null ? null : (
          <p className="dm-source" role="status">
            {lang === "en"
              ? `Loaded ${loaded.entries} entries from ${loaded.from}.`
              : `${loaded.from}에서 항목 ${loaded.entries}개를 불러왔습니다.`}
          </p>
        )}
      </fieldset>

      <fieldset className="verify-step">
        <legend>{T.step2[lang]}</legend>
        {(["public", "relay", "own"] as const).map((c) => (
          <label key={c} className="rpc-choice">
            <input type="radio" name="rpc" value={c} checked={choice === c} onChange={() => switchTo(c)} />
            <span>
              {T[c === "public" ? "publicRpc" : c][lang]}
              {c === "public" ? <code> {publicRpc}</code> : null}
            </span>
          </label>
        ))}
        {choice === "own" ? (
          <input
            className="own-rpc"
            value={own}
            onChange={(e) => setOwn(e.target.value)}
            placeholder="https://…"
            aria-label={T.own[lang]}
          />
        ) : null}
        {choice === "relay" ? <p className="dm-source">{T.relayNote[lang]}</p> : null}
      </fieldset>

      <div className="verify-actions">
        <button
          type="button"
          className="primary"
          disabled={loaded === null}
          onClick={() => loaded !== null && void run(choice, loaded.text, null)}
        >
          {T.verify[lang]}
        </button>
        <button type="button" disabled={loaded === null} onClick={tamperAndVerify}>
          {T.tamper[lang]}
        </button>
      </div>

      <div aria-live="polite" className="verify-status">
        {running && wait === null ? (
          <p className="dm-source">{fill(T.reading[lang], { rpc: rpcName, n: requests })}</p>
        ) : null}
        {wait === null ? null : (
          <div className="phase pending" role="status">
            <p>
              {wait.w.kind === "retry-after"
                ? lang === "en"
                  ? `The RPC asked this browser to wait ${wait.w.seconds} s before asking again. ${left} s left.`
                  : `RPC가 ${wait.w.seconds}초 기다린 뒤 다시 물으라고 했습니다. ${left}초 남음.`
                : wait.w.kind === "refused"
                  ? lang === "en"
                    ? `The RPC refused for now (HTTP 429) without saying for how long. Trying again in ${left} s.`
                    : `RPC가 지금은 거절했습니다(HTTP 429). 얼마나 기다릴지는 알려 주지 않았습니다. ${left}초 뒤 다시 시도합니다.`
                  : lang === "en"
                    ? `The RPC's answer could not be read by this browser (a refusal without CORS headers, or no network). Trying again in ${left} s.`
                    : `이 브라우저가 RPC의 응답을 읽지 못했습니다(CORS 헤더 없는 거절이거나 네트워크 없음). ${left}초 뒤 다시 시도합니다.`}
            </p>
            {choice !== "relay" ? (
              <button type="button" onClick={() => switchTo("relay")}>
                {T.switchTo[lang]}
              </button>
            ) : null}
          </div>
        )}
        {failure === null ? null : <p className="banner refuse">{failure}</p>}
        {outcome === null ? null : <Result o={outcome.o} tampered={outcome.tampered} lang={lang} />}
      </div>
    </section>
  );
}

function Result({ o, tampered, lang }: { o: Outcome; tampered: { entry: number; column: number } | null; lang: Lang }) {
  const where =
    tampered === null
      ? null
      : lang === "en"
        ? `One byte was changed in entry #${tampered.entry}, column ${tampered.column}.`
        : `항목 #${tampered.entry}의 ${tampered.column}번째 글자를 바꿨습니다.`;
  if (o.ok)
    return (
      <div className={`phase ${tampered === null ? "done" : "failed"}`} role="status">
        {where === null ? null : <p>{where}</p>}
        <p>
          <strong>{lang === "en" ? "✓ Chain verified." : "✓ 체인 검증됨."}</strong>{" "}
          {lang === "en"
            ? `${o.count} entries; every hash recomputed and every signature checked against the key ${short(o.signedBy ?? "")} the first entry publishes. Head ${short(o.head)}.`
            : `항목 ${o.count}개, 모든 해시를 다시 계산하고 모든 서명을 첫 항목이 공개한 키 ${short(o.signedBy ?? "")}로 확인. 헤드 ${short(o.head)}.`}
        </p>
        <p>
          {lang === "en"
            ? `${o.anchors} anchor${o.anchors === 1 ? "" : "s"} read from HSK Chain at block ${o.block.toLocaleString("en-US")}; each root is the record's hash at its entry, and the book's last root matches.`
            : `HSK Chain 블록 ${o.block.toLocaleString("en-US")}에서 앵커 ${o.anchors}개를 읽었고, 각 루트가 기록의 해당 항목 해시와 같으며 장부의 마지막 루트가 일치합니다.`}
        </p>
        <p className="dm-source">
          {lang === "en" ? `${o.requests} requests, ${o.waits} waits.` : `요청 ${o.requests}건, 대기 ${o.waits}번.`}
        </p>
      </div>
    );
  return (
    <div className={`phase ${tampered === null ? "failed" : "done"}`} role="status">
      {where === null ? null : <p>{where}</p>}
      <p>
        <strong>
          {lang === "en"
            ? `✗ ${o.brokenAt === null ? "The anchors do not match the record." : `Chain broken at entry #${o.brokenAt}.`}`
            : `✗ ${o.brokenAt === null ? "앵커가 기록과 맞지 않습니다." : `항목 #${o.brokenAt}에서 체인이 끊김.`}`}
        </strong>
        {tampered === null
          ? null
          : lang === "en"
            ? " This is what a changed record must do."
            : " 바뀐 기록은 이렇게 실패해야 합니다."}
      </p>
      <ul className="dm-source">
        {[...o.problems, ...o.anchorProblems].slice(0, 4).map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}
