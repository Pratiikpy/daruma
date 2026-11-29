"use client";
/**
 * The limits as a form (PRD C6, PRODUCT 4.6; `own-pod` StrategyForm): each rule a sentence with its number in it, its
 * allowed range and today's value beside it, wrong input refused in words as it is typed, and a summary of what the
 * limits will mean. It writes nothing: "Review" hands the change to the same proposal card the chat uses, which tells
 * what applies at once and what waits, and asks the owner's wallet.
 */
import { useMemo, useState, type FormEvent } from "react";
import { show, type Display } from "../../lib/controls/fields";
import { looserFields, type Field, type Mandate } from "../../lib/controls/mandate";
import type { Lang } from "../../lib/i18n";
import {
  DURATION_UNITS,
  FORM,
  formValue,
  patchFromForm,
  rangeOf,
  sentenceParts,
  writeSetParam,
  type Entry,
  type FormField,
  type RangeContext,
} from "../../lib/limits/form";
import { bi, type Facts } from "./shared";

export type Entries = Partial<Record<Field, Entry>>;

export function entriesOf(m: Mandate, c: RangeContext): Entries {
  return Object.fromEntries(FORM.map((x) => [x.field, formValue(x.field, m, c)])) as Entries;
}

const T = {
  title: bi("Change your limits", "한도 바꾸기"),
  main: bi("The rules", "규칙"),
  more: bi("More rules", "추가 규칙"),
  now: bi("now", "현재"),
  allowed: bi("allowed", "허용"),
  off: bi("0 switches it off", "0이면 꺼짐"),
  assets: bi("Trade these assets", "거래할 자산"),
  stopBuying: bi("Stop buying", "매수 중지"),
  tradeAgain: bi("Trade again", "거래 재개"),
  review: bi("Review the change", "변경 검토"),
  reset: bi("Back to the vault's values", "금고 값으로 되돌리기"),
  none: bi("Nothing is changed yet.", "아직 바뀐 것이 없습니다."),
  fix: bi("Fix the marked rules first.", "표시된 규칙을 먼저 고치세요."),
  close: bi("close the positions", "포지션 닫기"),
  keep: bi("keep the positions", "포지션 유지"),
};

export function LimitsForm({
  f,
  m,
  lang,
  entries,
  setEntries,
  onReview,
  onAsset,
}: {
  f: Facts;
  m: Mandate;
  lang: Lang;
  entries: Entries;
  setEntries: (e: Entries) => void;
  onReview: (set: string) => void;
  onAsset: (words: string) => void;
}) {
  const c: RangeContext = {
    quoteDecimals: f.quoteDecimals,
    quoteSymbol: f.quoteSymbol,
    maxTwapWindow: f.maxTwapWindow,
    now: f.blockTime,
  };
  const d: Display = { decimals: f.quoteDecimals, symbol: f.quoteSymbol };
  const [tried, setTried] = useState(false);
  const result = useMemo(() => patchFromForm(entries, m, c), [entries, m, c.maxTwapWindow, c.now]); // eslint-disable-line react-hooks/exhaustive-deps -- c is rebuilt each render from the same facts
  const next: Mandate = { ...m, ...result.patch };
  const changed = Object.keys(result.patch) as Field[];
  const looser = new Set(looserFields(next, m));
  const errors = Object.keys(result.errors).length;

  const set = (field: Field, e: Partial<Entry>) => {
    const cur = entries[field] ?? { text: "", unit: "" };
    setEntries({ ...entries, [field]: { ...cur, ...e } });
  };

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (errors > 0 || changed.length === 0) return;
    onReview(writeSetParam(result.patch));
  }

  const row = (x: FormField) => {
    const e = entries[x.field] ?? formValue(x.field, m, c);
    const [before, after] = sentenceParts(x, lang);
    const err = result.errors[x.field];
    const r = rangeOf(x.field, c);
    const id = `lf-${x.field}`;
    const isChanged = changed.includes(x.field);
    return (
      <div key={x.field} className={`lf-row${isChanged ? " changed" : ""}${err ? " bad" : ""}`}>
        <label htmlFor={id} className="lf-sentence">
          {/* a sentence that starts with its number (Korean "… 까지") is labelled by the words after it */}
          {before.trim().length > 0 ? before.trim() : after.trim()}
        </label>
        <span className="lf-input">
          {x.kind === "choice" ? (
            <select id={id} value={e.text} onChange={(ev) => set(x.field, { text: ev.target.value })}>
              <option value="close">{T.close[lang]}</option>
              <option value="keep">{T.keep[lang]}</option>
            </select>
          ) : (
            <input
              id={id}
              type={x.kind === "date" ? "date" : "text"}
              inputMode={x.kind === "date" ? undefined : "decimal"}
              value={e.text}
              aria-invalid={err !== undefined}
              aria-describedby={`${id}-hint`}
              onChange={(ev) => set(x.field, { text: ev.target.value })}
            />
          )}
          {x.kind === "duration" ? (
            <select
              aria-label={lang === "en" ? "unit" : "단위"}
              value={e.unit}
              onChange={(ev) => set(x.field, { unit: ev.target.value })}
            >
              {DURATION_UNITS.map((u) => (
                <option key={u.unit} value={u.unit}>
                  {u.name[lang]}
                </option>
              ))}
            </select>
          ) : x.kind === "quote" || x.kind === "percent" ? (
            <span className="unit">{e.unit}</span>
          ) : null}
          {after.trim().length > 0 && before.trim().length > 0 ? (
            <span className="lf-after">{after.trim()}</span>
          ) : null}
        </span>
        <span id={`${id}-hint`} className="dm-source lf-hint">
          {T.now[lang]}: {show(x.field, m[x.field], d, lang)} · {T.allowed[lang]}: {r.text[lang]}
          {isChanged
            ? ` · ${looser.has(x.field) ? (lang === "en" ? "looser: waits" : "완화: 대기") : lang === "en" ? "tighter: at once" : "강화: 즉시"}`
            : ""}
        </span>
        {err === undefined ? null : (
          <span className="lf-error" role="alert">
            {err[lang]}
          </span>
        )}
      </div>
    );
  };

  return (
    <form className="limits-form" onSubmit={onSubmit} aria-labelledby="lf-title" noValidate>
      <h3 id="lf-title">{T.title[lang]}</h3>
      <fieldset>
        <legend>{T.assets[lang]}</legend>
        <ul className="lf-assets">
          {f.assets.map((a) => {
            const buying = a.enabled && !a.sellOnly;
            return (
              <li key={a.pool}>
                <span className="dm-figure">{a.symbol}</span>
                <span className="dm-source">
                  {buying
                    ? lang === "en"
                      ? "bought and sold"
                      : "매수와 매도"
                    : lang === "en"
                      ? "sold only"
                      : "매도만"}
                </span>
                <button
                  type="button"
                  onClick={() => onAsset(buying ? `stop buying ${a.symbol}` : `trade ${a.symbol} again`)}
                >
                  {lang === "en"
                    ? `${(buying ? T.stopBuying : T.tradeAgain).en} ${a.symbol}`
                    : `${a.symbol} ${(buying ? T.stopBuying : T.tradeAgain).ko}`}
                </button>
              </li>
            );
          })}
        </ul>
      </fieldset>
      <fieldset>
        <legend>{T.main[lang]}</legend>
        {FORM.filter((x) => x.main).map(row)}
      </fieldset>
      <details
        className="lf-more"
        open={FORM.some((x) => !x.main && (changed.includes(x.field) || result.errors[x.field]))}
      >
        <summary>{T.more[lang]}</summary>
        <fieldset>
          <legend className="sr-only">{T.more[lang]}</legend>
          {FORM.filter((x) => !x.main).map(row)}
        </fieldset>
      </details>
      <div className="lf-summary" aria-live="polite">
        {changed.length === 0 ? (
          <p>{T.none[lang]}</p>
        ) : (
          <ul>
            {changed.map((k) => (
              <li key={k}>
                <span>{FORM.find((x) => x.field === k)?.sentence[lang].replace("…", show(k, next[k], d, lang))}</span>
                <span className={`dm-source ${looser.has(k) ? "risk" : ""}`}>
                  {" "}
                  ({show(k, m[k], d, lang)} → {show(k, next[k], d, lang)})
                </span>
              </li>
            ))}
          </ul>
        )}
        {tried && errors > 0 ? (
          <p className="lf-error" role="alert">
            {T.fix[lang]}
          </p>
        ) : null}
      </div>
      <div className="lf-actions">
        <button type="submit" className="primary" disabled={changed.length === 0 || errors > 0}>
          {T.review[lang]}
        </button>
        <button
          type="button"
          onClick={() => setEntries(entriesOf(m, c))}
          disabled={changed.length === 0 && errors === 0}
        >
          {T.reset[lang]}
        </button>
      </div>
    </form>
  );
}
