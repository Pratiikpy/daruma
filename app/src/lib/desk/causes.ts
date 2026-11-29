/**
 * The spread watch's causes and world states in the reader's language. The core writes them in English from a fixed
 * set of rules (`execution/pool.py` `causes_of`, `reference/fuse.py`); each is matched exactly and its numbers carried
 * over. A wording this file does not know is shown as the core wrote it, never guessed at.
 */
import type { Lang } from "../i18n";

const STATE_KO: Readonly<Record<string, string>> = { ok: "정상", degraded: "저하", down: "중단" };

export function stateText(state: string, lang: Lang): string {
  return lang === "en" ? state : (STATE_KO[state] ?? state);
}

const RULES: readonly [RegExp, (m: RegExpMatchArray) => string][] = [
  [
    /^world price uncertain \((\w+): (\d+) agreeing venues(?:; the books cannot fill (\d+) USDT)?\)$/,
    (m) =>
      `외부 가격 불확실(${STATE_KO[m[1] ?? ""] ?? m[1]}: 일치하는 거래소 ${m[2]}곳${m[3] === undefined ? "" : `; 호가로 ${m[3]} USDT를 채울 수 없음`})`,
  ],
  [
    /^stale pool: no swap moved it in the last (\d+) s$/,
    (m) => `정체된 풀: 최근 ${m[1]}초 동안 가격을 움직인 거래 없음`,
  ],
  [/^thin liquidity: ([\d.]+) bps of impact at this size$/, (m) => `얇은 유동성: 이 크기에서 가격 영향 ${m[1]}bp`],
  [
    /^world moved: (-?\d+) bps in (\d+) s, pool has not followed$/,
    (m) => `외부 가격 이동: ${m[2]}초 동안 ${m[1]}bp, 풀은 따라오지 않음`,
  ],
  [/^unknown$/, () => "알 수 없음"],
];

export function causeText(cause: string, lang: Lang): string {
  if (lang === "en") return cause;
  for (const [re, ko] of RULES) {
    const m = cause.match(re);
    if (m !== null) return ko(m);
  }
  return cause;
}
