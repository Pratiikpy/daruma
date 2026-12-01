/**
 * HSK Chain's two networks as the app uses them: the public RPC and the explorer (each checked against the other: their
 * latest blocks matched on 2026-11-29) and HSKSwap's QuoterV2, all from `research/hsk/HSK_FACTS.md`.
 */
import type { Address, Hex } from "viem";

export interface ChainInfo {
  readonly name: string;
  readonly rpc: string;
  readonly explorer: string;
  readonly quoterV2: Address;
  /** HSKSwap's V3 factory (gateway/src/config/networks.ts): where an unlisted pool is looked up. */
  readonly v3Factory: Address;
  /** Wrapped HSK (gateway/src/config/networks.ts `weth9`): gas is paid in HSK and valued at its pool. */
  readonly whsk: Address;
}

export const CHAINS: Readonly<Record<number, ChainInfo>> = {
  133: {
    name: "HashKey Chain Testnet",
    rpc: "https://testnet.hsk.xyz",
    explorer: "https://testnet-explorer.hskchain.net",
    quoterV2: "0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC",
    v3Factory: "0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0",
    whsk: "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6",
  },
  177: {
    name: "HashKey Chain",
    rpc: "https://mainnet.hsk.xyz",
    explorer: "https://hsk.blockscout.com",
    quoterV2: "0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD",
    v3Factory: "0x972cA9D1662F5e029cD18327D29026532E84c742",
    whsk: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
  },
};

/** A transaction or an address on the chain's explorer; null on a chain the app does not know. */
export function explorerTx(chainId: number, tx: Hex): string | null {
  const c = CHAINS[chainId];
  return c === undefined ? null : `${c.explorer}/tx/${tx}`;
}

export function explorerAddress(chainId: number, a: Address): string | null {
  const c = CHAINS[chainId];
  return c === undefined ? null : `${c.explorer}/address/${a}`;
}
