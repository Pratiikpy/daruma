/**
 * The visitor's language and theme, from their cookies, so the server renders the first paint in their choice. With no
 * cookie, the language follows the browser's `Accept-Language` (Korean when it asks for Korean first) and the theme is
 * Charm, the brand's default.
 */
import "server-only";
import { cookies, headers } from "next/headers";
import { isLang, isTheme, type Lang, type Theme } from "../lib/i18n";

export const LANG_COOKIE = "daruma_lang";
export const THEME_COOKIE = "daruma_theme";

export interface Prefs {
  readonly lang: Lang;
  readonly theme: Theme;
}

export async function readPrefs(): Promise<Prefs> {
  const [c, h] = await Promise.all([cookies(), headers()]);
  const lang = c.get(LANG_COOKIE)?.value;
  const theme = c.get(THEME_COOKIE)?.value;
  const accept = (h.get("accept-language") ?? "").trim().toLowerCase();
  return {
    lang: isLang(lang) ? lang : accept.startsWith("ko") ? "ko" : "en",
    theme: isTheme(theme) ? theme : "charm",
  };
}
