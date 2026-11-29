/** The sentence a screen adds when HSK Chain's public RPC has asked the server to wait (Z7b). */
import type { Bilingual, Lang } from "./i18n";

export function busyLine(until: number, lang: Lang): string {
  const at = new Date(until).toISOString().slice(11, 19);
  const s: Bilingual = {
    en: `HSK Chain's public RPC asked us to wait; the next read is at ${at} UTC.`,
    ko: `HSK Chain 공개 RPC가 잠시 기다려 달라고 했습니다. 다음 읽기는 ${at} UTC입니다.`,
  };
  return s[lang];
}
