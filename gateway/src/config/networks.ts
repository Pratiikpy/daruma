// The two HSK Chain networks Daruma runs on. Every address here was read back from the chain
// (research/hsk/HSK_FACTS.md) and is checked again at every start (src/startup/verify.ts); nothing is trusted from
// this file alone.
import { getAddress, type Address } from "viem";

export interface TokenConfig {
  readonly address: Address;
  /** What the token reports; the startup check reads `decimals()` and refuses a mismatch. */
  readonly decimals: number;
  readonly symbol: string;
}

export interface PoolConfig {
  readonly address: Address;
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
}

export interface NetworkConfig {
  readonly chainId: 133 | 177;
  readonly name: "hsk-mainnet" | "hsk-testnet";
  readonly rpcUrl: string;
  /** A WebSocket endpoint for new heads, where the network has one that answers (E1 probe P10). */
  readonly wsUrl: string | null;
  readonly contracts: {
    readonly v3Factory: Address;
    readonly swapRouter02: Address;
    readonly quoterV2: Address;
    readonly tickLens: Address;
    readonly multicall3: Address;
    readonly weth9: Address;
  };
  /** The block that holds the factory's deployment: pool discovery reads `PoolCreated` logs from here. */
  readonly factoryDeployBlock: bigint;
  readonly tokens: Readonly<Record<string, TokenConfig>>;
  /** The pools Daruma trades; discovery finds every other pool. */
  readonly pools: readonly PoolConfig[];
  readonly subgraphUrl: string;
  /** The largest `eth_getLogs` range the RPC accepts, measured (E1 probe P4 and B4). */
  readonly maxLogRange: bigint;
}

const a = (value: string): Address => getAddress(value);

const MAINNET_TOKENS = {
  WHSK: { address: a("0xB210D2120d57b758EE163cFfb43e73728c471Cf1"), decimals: 18, symbol: "WHSK" },
  USDT: { address: a("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"), decimals: 6, symbol: "USDT" },
  WETH: { address: a("0xefd4bC9afD210517803f293ABABd701CaeeCdfd0"), decimals: 18, symbol: "WETH" },
  WBTC: { address: a("0x6119CA49a79f5825C8B345F8d7aC36B272565b14"), decimals: 8, symbol: "WBTC" },
} as const;

const TESTNET_TOKENS = {
  WHSK: { address: a("0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6"), decimals: 18, symbol: "WHSK" },
  USDT: { address: a("0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F"), decimals: 18, symbol: "USDT" },
} as const;

export const MAINNET: NetworkConfig = Object.freeze({
  chainId: 177,
  name: "hsk-mainnet",
  rpcUrl: "https://mainnet.hsk.xyz",
  wsUrl: "wss://mainnet.hsk.xyz/ws",
  contracts: Object.freeze({
    v3Factory: a("0x972cA9D1662F5e029cD18327D29026532E84c742"),
    swapRouter02: a("0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3"),
    quoterV2: a("0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD"),
    tickLens: a("0x0BA7274A183d9f91a0387d45853613B2d626A590"),
    multicall3: a("0xcA11bde05977b3631167028862bE2a173976CA11"),
    weth9: a("0xB210D2120d57b758EE163cFfb43e73728c471Cf1"),
  }),
  factoryDeployBlock: 17_359_296n,
  tokens: Object.freeze(MAINNET_TOKENS),
  pools: Object.freeze([
    {
      address: a("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"),
      token0: MAINNET_TOKENS.WHSK.address,
      token1: MAINNET_TOKENS.USDT.address,
      fee: 3000,
    },
    {
      address: a("0xb92b79ed6b370D5cFee2E14B1D0983C258304C16"),
      token0: MAINNET_TOKENS.WETH.address,
      token1: MAINNET_TOKENS.USDT.address,
      fee: 3000,
    },
    {
      address: a("0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A"),
      token0: MAINNET_TOKENS.WBTC.address,
      token1: MAINNET_TOKENS.USDT.address,
      fee: 3000,
    },
  ]),
  subgraphUrl: "https://graphnode.hashkeychain.net/subgraphs/name/hskdex-subgraph",
  maxLogRange: 5_000n,
});

export const TESTNET: NetworkConfig = Object.freeze({
  chainId: 133,
  name: "hsk-testnet",
  rpcUrl: "https://testnet.hsk.xyz",
  wsUrl: null,
  contracts: Object.freeze({
    v3Factory: a("0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0"),
    swapRouter02: a("0xa6914E66690c6794244B5f66a09eAEbf66254237"),
    quoterV2: a("0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC"),
    tickLens: a("0x73942976823088508a2C6c8055DF71107DB1d8db"),
    multicall3: a("0xcA11bde05977b3631167028862bE2a173976CA11"),
    weth9: a("0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6"),
  }),
  factoryDeployBlock: 22_283_880n,
  tokens: Object.freeze(TESTNET_TOKENS),
  pools: Object.freeze([
    {
      // the 0.05% pool: the vault lists it (its 0.30% sibling keeps too little history, contracts/test)
      address: a("0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab"),
      token0: TESTNET_TOKENS.USDT.address,
      token1: TESTNET_TOKENS.WHSK.address,
      fee: 500,
    },
  ]),
  subgraphUrl: "https://graphnode-testnet.hashkeychain.net/subgraphs/name/hskdex-subgraph-testnet",
  maxLogRange: 5_000n,
});

export const NETWORKS: Readonly<Record<133 | 177, NetworkConfig>> = Object.freeze({ 133: TESTNET, 177: MAINNET });

/** The network for a chain id, or a clear refusal. */
export function networkFor(chainId: number): NetworkConfig {
  if (chainId === 133 || chainId === 177) return NETWORKS[chainId];
  throw new Error(`unsupported chain id ${chainId}: Daruma runs on HSK Chain mainnet (177) and testnet (133)`);
}
