"use client";
/**
 * What Daruma is doing (PRD C7, F46): the agent's latest steps from its signed record and the gateway's journal, each
 * with its state and when, refreshed every ten seconds. Adapted from nofx's `PlanningActivity` (a human name per
 * step, running, done or failed, with its time). When a source cannot be read the panel says so rather than looking
 * idle.
 */
import { useCallback, useEffect, useState } from "react";
import type { TraceStep } from "../lib/answer/trace";
import { afterLoad } from "./afterLoad";

type Lang = "en" | "ko";

interface Trace {
  readonly steps: readonly TraceStep[];
  readonly recordRead: boolean;
  readonly gatewayRead: boolean;
}

const POLL_MS = 10_000;
const GLYPH: Readonly<Record<TraceStep["state"], string>> = { done: "✓", running: "…", failed: "✕" };
const WORD: Readonly<Record<TraceStep["state"], Readonly<Record<Lang, string>>>> = {
  done: { en: "done", ko: "완료" },
  running: { en: "in progress", ko: "진행 중" },
  failed: { en: "refused or failed", ko: "거부 또는 실패" },
};

function ago(at: string, now: number, lang: Lang): string {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (!Number.isFinite(s)) return "";
  if (s < 90) return lang === "en" ? `${s} s ago` : `${s}초 전`;
  if (s < 5_400) return lang === "en" ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 60)}분 전`;
  if (s < 129_600) return lang === "en" ? `${Math.round(s / 3_600)} h ago` : `${Math.round(s / 3_600)}시간 전`;
  return at.slice(0, 16).replace("T", " ") + " UTC";
}

export function TraceView({ lang, serverNow }: { lang: Lang; serverNow: number }) {
  const [trace, setTrace] = useState<Trace | null>(null);
  const [now, setNow] = useState(serverNow * 1000);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/trace", { cache: "no-store" });
      if (res.ok) setTrace((await res.json()) as Trace);
    } catch {
      // the next poll tries again; what was shown stays
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    const cancelFirst = afterLoad(() => void load());
    const id = setInterval(() => void load(), POLL_MS);
    return () => {
      cancelFirst();
      clearInterval(id);
    };
  }, [load]);

  return (
    <section className="card trace" aria-labelledby="trace-title">
      <h2 id="trace-title" className="controls-title">
        {lang === "en" ? "What Daruma is doing" : "다루마가 하는 일"}
      </h2>
      {trace === null ? (
        <p className="dm-source">{lang === "en" ? "Reading the record…" : "기록을 읽는 중…"}</p>
      ) : (
        <>
          {trace.steps.length === 0 && (
            <p className="empty">{lang === "en" ? "No steps to show yet." : "아직 보여 줄 단계가 없습니다."}</p>
          )}
          <ol className="steps">
            {trace.steps.map((s) => (
              <li
                key={`${s.source.kind}:${s.source.kind === "record" ? s.source.entry : s.source.intent}:${s.at}`}
                className={`step ${s.state}`}
              >
                <span className="glyph" aria-hidden="true">
                  {GLYPH[s.state]}
                </span>
                <span className="what">
                  {s.what[lang]}
                  <span className="sr-only"> ({WORD[s.state][lang]})</span>
                </span>
                <span className="dm-source">
                  {ago(s.at, now, lang)} ·{" "}
                  {s.source.kind === "record"
                    ? `${lang === "en" ? "record" : "기록"} #${s.source.entry}`
                    : lang === "en"
                      ? "gateway"
                      : "게이트웨이"}
                </span>
              </li>
            ))}
          </ol>
          {(!trace.recordRead || !trace.gatewayRead) && (
            <p className="note">
              {!trace.recordRead &&
                (lang === "en"
                  ? "The signed record is not available here, so the agent's decisions are not shown. "
                  : "여기서는 서명된 기록을 읽을 수 없어 에이전트의 결정이 보이지 않습니다. ")}
              {!trace.gatewayRead &&
                (lang === "en"
                  ? "The gateway could not be asked, so transactions on their way are not shown."
                  : "게이트웨이에 묻지 못해 진행 중인 거래가 보이지 않습니다.")}
            </p>
          )}
        </>
      )}
    </section>
  );
}
