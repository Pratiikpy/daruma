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
