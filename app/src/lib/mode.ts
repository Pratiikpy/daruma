/**
 * Paper or live (PRD Q1, PRODUCT 3 rule 8). The mode is read from the node, never set in configuration: paper mode
 * runs the whole product on a local fork of HSK Chain mainnet (`research/harvest/paper-mode.md`), and a fork's node
 * names itself in `web3_clientVersion`. Paper and live therefore differ only in the RPC endpoint, and a paper badge
 * cannot be configured away.
 */
import type { Bilingual } from "./i18n";

export type Mode = "live" | "paper";

/** The local development nodes a fork runs on; any other answer, or none, is a live network. */
const FORK_NODES = /^(anvil|hardhat(network)?|ganache)\b/i;

export function modeOf(clientVersion: string | null): Mode {
  return clientVersion !== null && FORK_NODES.test(clientVersion.trim()) ? "paper" : "live";
}

export const MODE_TEXT: Readonly<Record<Mode, { badge: Bilingual; note: Bilingual | null }>> = {
  live: { badge: { en: "LIVE", ko: "실거래" }, note: null },
  paper: {
    badge: { en: "PAPER", ko: "모의" },
    note: {
      en: "Paper mode: the same agent on a copy of HSK Chain mainnet that follows mainnet's prices. Every figure here is paper; no real money moves.",
      ko: "모의 모드: 메인넷 가격을 따라가는 HSK Chain 메인넷 복사본에서 같은 에이전트가 움직입니다. 여기의 모든 수치는 모의이며 실제 돈은 움직이지 않습니다.",
    },
  },
};

/** The sync trader's latest report, as the paper note shows it (`server/paperSync.ts` reads it). */
export interface PaperSync {
  readonly atMs: number;
  /** The largest price gap to mainnet after the sync, in basis points, over every tracked pool. */
  readonly worstBps: number;
  readonly pools: number;
  readonly error: string | null;
}

/** How closely the paper market follows mainnet's, and how long ago it was synced; an old or failed sync is said. */
export function syncLine(s: PaperSync, nowS: number, lang: "en" | "ko"): string {
  const age = Math.max(0, nowS - Math.floor(s.atMs / 1000));
  if (s.error !== null)
    return lang === "en"
      ? `The last price sync failed (${s.error}), ${age} s ago.`
      : `마지막 가격 동기화 실패(${s.error}), ${age}초 전.`;
  const bp = s.worstBps < 0.01 ? "under 0.01" : s.worstBps.toFixed(2);
  const bpKo = s.worstBps < 0.01 ? "0.01 미만" : s.worstBps.toFixed(2);
  return lang === "en"
    ? `Prices synced to mainnet ${age} s ago: ${s.pools} pools, the widest ${bp} bp off.`
    : `${age}초 전 메인넷 가격에 맞춤: 풀 ${s.pools}개, 가장 큰 차이 ${bpKo}bp.`;
}

/** The tag on a figure read from the chain at a block: "live" on a live network, "paper" on paper mode's copy. */
export function readTag(mode: Mode | null | undefined, lang: "en" | "ko"): string {
  if (mode === "paper") return lang === "en" ? "paper" : "모의";
  return lang === "en" ? "live" : "실시간";
}

/** Where this deployment runs, said from its chain and mode, never fixed in the copy. */
export function runsOn(chainId: number, mode: Mode | null | undefined, lang: "en" | "ko"): string {
  if (mode === "paper")
    return lang === "en"
      ? `Running in paper mode on a copy of HSK Chain mainnet (chain ${chainId}): no real funds.`
      : `HSK Chain 메인넷 복사본(체인 ${chainId})에서 모의 모드로 운영 중입니다: 실제 자금이 아닙니다.`;
  if (chainId === 133)
    return lang === "en"
      ? "Running on HSK Chain testnet (chain 133) with test funds."
      : "HSK Chain 테스트넷(체인 133)에서 테스트 자금으로 운영 중입니다.";
  if (chainId === 177)
    return lang === "en"
      ? "Running on HSK Chain mainnet (chain 177) with real funds."
      : "HSK Chain 메인넷(체인 177)에서 실제 자금으로 운영 중입니다.";
  return lang === "en" ? `Running on chain ${chainId}.` : `체인 ${chainId}에서 운영 중입니다.`;
}
