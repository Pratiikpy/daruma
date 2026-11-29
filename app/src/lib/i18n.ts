/**
 * The app's two languages (PRD C8). Every string a visitor reads exists in English and in Korean; the visitor chooses,
 * the server renders the choice, and an answer follows the language it was asked in.
 */
export type Lang = "en" | "ko";

export interface Bilingual {
  readonly en: string;
  readonly ko: string;
}

export const LANGS: readonly Lang[] = ["en", "ko"];

export function isLang(v: unknown): v is Lang {
  return v === "en" || v === "ko";
}

/** The three themes of the brand kit (`packages/brand`), by the name its CSS uses. */
export type Theme = "charm" | "stationery" | "pastel";
export const THEMES: readonly Theme[] = ["charm", "stationery", "pastel"];

export function isTheme(v: unknown): v is Theme {
  return v === "charm" || v === "stationery" || v === "pastel";
}

export const THEME_NAME: Readonly<Record<Theme, Bilingual>> = {
  charm: { en: "Charm", ko: "부적" },
  stationery: { en: "Stationery", ko: "문구" },
  pastel: { en: "Pastel", ko: "파스텔" },
};
