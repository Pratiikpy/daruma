"use client";
/**
 * Every version of the limits (PRODUCT 4.6): when it applied, by which transaction, and what changed from the one
 * before, with each loosening shown as such; and every loosening queued or cancelled. From the vault's own events.
 * The newest few are drawn at once and the rest on request: a vault with dozens of versions would otherwise put
 * hundreds of elements on the page for a list read from the top (F4b).
 */
import { useEffect, useRef, useState } from "react";
import { explorerTx } from "../../lib/chains";
import { LABEL, show, type Display } from "../../lib/controls/fields";
import type { Field, Mandate } from "../../lib/controls/mandate";
import type { Lang } from "../../lib/i18n";
import { bi, hex, short, utc, type Facts } from "./shared";

const T = {
  title: bi("History of your limits", "한도 기록"),
  applied: bi("Version {v} applied", "버전 {v} 적용"),
  tightened: bi("The agent narrowed version {v}", "에이전트가 버전 {v}를 좁힘"),
  tightenedWhy: bi(
    "The agent may only narrow a limit, and it keeps your version number, so a change you signed for the next version still applies.",
    "에이전트는 한도를 좁히기만 할 수 있고 버전 번호는 그대로 두므로, 다음 버전으로 서명한 변경은 그대로 적용됩니다.",
  ),
  first: bi("the first limits, set when the vault was made", "금고를 만들 때 정한 첫 한도"),
  unread: bi("what changed could not be read", "바뀐 내용을 읽지 못했습니다"),
  queued: bi("Loosening to version {v} queued; it may apply from {at}", "버전 {v}로 완화 대기, {at}부터 적용 가능"),
  cancelled: bi("A queued loosening was cancelled", "대기 중인 완화가 취소됨"),
  looser: bi("looser", "완화"),
  tighter: bi("tighter", "강화"),
  empty: bi("No history yet.", "아직 기록이 없습니다."),
  all: bi("Show all {n} entries", "{n}건 모두 보기"),
  shown: bi("Showing the newest {n} of {total}.", "최신 {n}건 / 전체 {total}건을 보여 줍니다."),
};

/** How many entries are drawn before "show all". */
export const FIRST_ENTRIES = 5;

const fill = (s: string, v: Readonly<Record<string, string>>): string =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? "");

export function History({ f, lang }: { f: Facts; lang: Lang }) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  // the button that showed the rest is gone once it has: focus goes to the first entry it revealed, so a keyboard or
  // screen reader user carries on from there instead of from the top of the page
  useEffect(() => {
    const first = all ? list.current?.children[FIRST_ENTRIES] : undefined;
    if (!(first instanceof HTMLElement)) return;
    first.tabIndex = -1;
    first.focus();
  }, [all]);
  const rows = all ? f.history : f.history.slice(0, FIRST_ENTRIES);
  const d: Display = { decimals: f.quoteDecimals, symbol: f.quoteSymbol };
  const val = (field: Field, v: unknown): string =>
    show(field, (typeof v === "string" ? BigInt(v) : v) as Mandate[Field], d, lang);
  return (
    <section className="card history" aria-labelledby="history-title">
      <h2 id="history-title" className="controls-title">
        {T.title[lang]}
      </h2>
      {f.history.length === 0 ? (
        <p>{T.empty[lang]}</p>
      ) : (
        <>
          <ol ref={list}>
            {rows.map((r) => {
              const link = explorerTx(f.chainId, hex(r.tx));
              const when = (
                <span className="dm-source">
                  {utc(r.time)} · block {Number(r.block).toLocaleString("en-US")} ·{" "}
                  {link === null ? (
                    short(r.tx)
                  ) : (
                    <a href={link} target="_blank" rel="noopener noreferrer">
                      {short(r.tx)} ↗
                    </a>
                  )}
                </span>
              );
              if (r.kind === "cancelled")
                return (
                  <li key={r.tx + r.kind}>
                    <strong>{T.cancelled[lang]}</strong> {when}
                  </li>
                );
              if (r.kind === "queued")
                return (
                  <li key={r.tx + r.kind}>
                    <strong>{fill(T.queued[lang], { v: r.version, at: utc(r.at) })}</strong> {when}
                  </li>
                );
              const byAgent = r.tightening !== null && r.tightening !== undefined;
              return (
                <li key={r.tx + r.kind + String(r.logIndex)}>
                  <strong>{fill((byAgent ? T.tightened : T.applied)[lang], { v: r.version })}</strong> {when}
                  {byAgent ? <p className="dm-source">{T.tightenedWhy[lang]}</p> : null}
                  {r.changes === null ? (
                    <p className="dm-source">{r.version === "1" ? T.first[lang] : T.unread[lang]}</p>
                  ) : (
                    <ul className="changes">
                      {r.changes.map((c) => (
                        <li key={c.field}>
                          {LABEL[c.field][lang]}: <span className="dm-figure">{val(c.field, c.from)}</span> →{" "}
                          <span className="dm-figure">{val(c.field, c.to)}</span>{" "}
                          <span className={c.looser ? "risk" : "allow"}>
                            ({(c.looser ? T.looser : T.tighter)[lang]})
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ol>
          {all || f.history.length <= FIRST_ENTRIES ? null : (
            <p className="history-more">
              <span className="dm-source">
                {fill(T.shown[lang], { n: String(rows.length), total: String(f.history.length) })}
              </span>{" "}
              <button type="button" onClick={() => setAll(true)}>
                {fill(T.all[lang], { n: String(f.history.length) })}
              </button>
            </p>
          )}
        </>
      )}
    </section>
  );
}
