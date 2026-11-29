"use client";
/**
 * The visitor's language and theme (PRD C8; docs/DESIGN.md 3). The choice is kept in a cookie so the server renders the
 * next page in it, and the page is refreshed now so nothing is shown in the old choice.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { THEME_NAME, THEMES, type Lang, type Theme } from "../lib/i18n";

const YEAR = 365 * 86_400;

function remember(name: string, value: string): void {
  document.cookie = `${name}=${value}; Path=/; Max-Age=${YEAR}; SameSite=Lax`;
}

export function Prefs({ lang, theme }: { lang: Lang; theme: Theme }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [shown, setShown] = useState(theme);
  const setLang = (l: Lang) => {
    remember("daruma_lang", l);
    document.documentElement.lang = l;
    start(() => router.refresh());
  };
  const setTheme = (t: Theme) => {
    remember("daruma_theme", t);
    document.documentElement.dataset.theme = t;
    setShown(t);
  };
  return (
    <details className="prefs-menu">
      <summary>
        {lang === "en" ? "English" : "한국어"} · {THEME_NAME[shown][lang]}
      </summary>
      <div className="prefs" aria-busy={pending}>
        <div role="group" aria-label={lang === "en" ? "Language" : "언어"} className="seg">
          <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")} lang="en">
            English
          </button>
          <button type="button" aria-pressed={lang === "ko"} onClick={() => setLang("ko")} lang="ko">
            한국어
          </button>
        </div>
        <label className="theme">
          <span className="sr-only">{lang === "en" ? "Theme" : "테마"}</span>
          <select value={shown} onChange={(e) => setTheme(e.target.value as Theme)}>
            {THEMES.map((t) => (
              <option key={t} value={t}>
                {THEME_NAME[t][lang]}
              </option>
            ))}
          </select>
        </label>
      </div>
    </details>
  );
}
