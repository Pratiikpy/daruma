/**
 * What makes a rule well formed, as the vault and the gateway both require it (`VaultLedger.planRule`,
 * `gateway/src/http/rules.ts`): a pool the vault lists, a total, a most-per-fill no larger than the total, and an end
 * date still ahead. The first thing wrong, in plain words, or null.
 */
import type { Bilingual } from "../i18n";
import type { RuleTerms } from "./types";

export function ruleProblem(
  r: RuleTerms,
  f: { readonly now: number; readonly pools: readonly { readonly pool: string }[] },
): Bilingual | null {
  if (!f.pools.some((p) => p.pool.toLowerCase() === r.pool.toLowerCase())) {
    return {
      en: "That pool is not one this vault lists, so it cannot trade it.",
      ko: "이 금고에 등록되지 않은 풀이라 거래할 수 없습니다.",
    };
  }
  if (r.total === 0n || r.maxPerFill === 0n || r.maxPerFill > r.total) {
    return {
      en: "The rule is not complete: it needs a total, and a most-per-fill no larger than the total.",
      ko: "규칙이 완전하지 않습니다. 총량과, 총량을 넘지 않는 1회 최대량이 필요합니다.",
    };
  }
  if (r.expiry <= BigInt(f.now)) {
    return {
      en: "This rule has already ended, so there is nothing to keep.",
      ko: "이미 종료된 규칙이라 보관할 것이 없습니다.",
    };
  }
  return null;
}
