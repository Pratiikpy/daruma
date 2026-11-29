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
}

export const CHAINS: Readonly<Record<number, ChainInfo>> = {
  133: {
    name: "HashKey Chain Testnet",
    rpc: "https://testnet.hsk.xyz",
    explorer: "https://testnet-explorer.hskchain.net",
    quoterV2: "0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC",
  },
  177: {
    name: "HashKey Chain",
    rpc: "https://mainnet.hsk.xyz",
    explorer: "https://hsk.blockscout.com",
    quoterV2: "0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD",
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
