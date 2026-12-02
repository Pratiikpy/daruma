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

/** The four themes of the brand kit (`packages/brand`), by the name its CSS uses; Night is the dark one. */
export type Theme = "charm" | "stationery" | "pastel" | "night";
export const THEMES: readonly Theme[] = ["charm", "stationery", "pastel", "night"];

export function isTheme(v: unknown): v is Theme {
  return v === "charm" || v === "stationery" || v === "pastel" || v === "night";
}

export const THEME_NAME: Readonly<Record<Theme, Bilingual>> = {
  charm: { en: "Charm", ko: "부적" },
  stationery: { en: "Stationery", ko: "문구" },
  pastel: { en: "Pastel", ko: "파스텔" },
  night: { en: "Night", ko: "밤" },
};

/** No theme picked: Charm in light, Night when the device is set to dark (PRD F69). */
export const DEVICE_THEME: Bilingual = { en: "Match my device", ko: "기기 설정 따르기" };
/** The same, short enough for the preferences button on a 320 px screen (QA 2026-12-02: the long form widened it). */
export const DEVICE_THEME_SHORT: Bilingual = { en: "Auto", ko: "자동" };
