// HSKSwap's own smart order router (`@hskswap/smart-order-router`), built as HSKSwap's routing service builds it for
// HashKey (research/harvest/hskswap-sdk.md section 3.2 and 10, proven by research/hsk/sdk_quote_check): V3 only, the
// hskdex subgraph with the on-chain fallback. It is a second opinion: it proposes a route, and the gateway re-quotes
// that route directly through QuoterV2 at the router's own block. Its amount must equal the direct quote exactly, or
// the quote is refused (research/harvest/CHAIN_LAYER_SPEC.md 6.4). Nothing it returns is sent anywhere.
//
// The SDK runs on ethers v5 and lives only in this module. `@uniswap/router-sdk`'s ES build cannot be imported by
// Node, so it is loaded with `require` (research/hsk/HSK_FACTS.md, E1 SDK check).
import { createRequire } from "node:module";
import { getAddress, type Address } from "viem";
import type { NetworkConfig } from "../config/networks.js";
import type { Route, TradeType } from "./direct.js";

const require = createRequire(import.meta.url);

interface SorModules {
  readonly providers: typeof import("@ethersproject/providers");
  readonly sdkCore: typeof import("@hskswap/sdk-core");
  readonly sor: Record<string, unknown>;
  readonly routerSdk: { Protocol: { V3: unknown } };
  readonly NodeCache: new (opts: { stdTTL: number; useClones: boolean }) => unknown;
}

let modules: SorModules | null = null;
function load(): SorModules {
  if (modules === null) {
    modules = {
      providers: require("@ethersproject/providers") as SorModules["providers"],
      sdkCore: require("@hskswap/sdk-core") as SorModules["sdkCore"],
      sor: require("@hskswap/smart-order-router") as Record<string, unknown>,
      routerSdk: require("@uniswap/router-sdk") as SorModules["routerSdk"],
      NodeCache: require("node-cache") as SorModules["NodeCache"],
    };
  }
  return modules;
}

export interface SorRoute {
  /** The block the router quoted at. */
  readonly blockNumber: bigint;
  /** The router's amount: out for an exact input, in for an exact output. */
  readonly quote: bigint;
  /** Each split of the trade, with its share of the amount and its pools. */
  readonly splits: readonly { readonly amount: bigint; readonly route: Route; readonly quote: bigint }[];
  readonly estimatedGasUsed: bigint;
}

export interface SorTokens {
  readonly tokenIn: { readonly address: Address; readonly decimals: number };
  readonly tokenOut: { readonly address: Address; readonly decimals: number };
}

type Construct = new (...args: unknown[]) => unknown;

/** A router for one network. Construction reads nothing from the chain; `route` does. */
export function createSor(
  net: NetworkConfig,
): (tokens: SorTokens, tradeType: TradeType, amount: bigint) => Promise<SorRoute | null> {
  const m = load();
  const need = (name: string): Construct => {
    const c = m.sor[name];
    if (typeof c !== "function") throw new Error(`@hskswap/smart-order-router has no ${name}: an unexpected version`);
    return c as Construct;
  };
  const swapType = (m.sor.SwapType as { SWAP_ROUTER_02: unknown } | undefined)?.SWAP_ROUTER_02;
  if (swapType === undefined) throw new Error("@hskswap/smart-order-router has no SwapType: an unexpected version");
  const provider = new m.providers.StaticJsonRpcProvider(net.rpcUrl, net.chainId);
  const multicall = new (need("UniswapMulticallProvider"))(net.chainId, provider, 375_000);
  const cache = (ttl: number): unknown => new (need("NodeJSCache"))(new m.NodeCache({ stdTTL: ttl, useClones: false }));
  const v3PoolProvider = new (need("CachingV3PoolProvider"))(
    net.chainId,
    new (need("V3PoolProvider"))(net.chainId, multicall),
    cache(15),
  );
  const v3SubgraphProvider = new (need("V3SubgraphProviderWithFallBacks"))([
    new (need("CachingV3SubgraphProvider"))(
      net.chainId,
      new (need("V3SubgraphProvider"))(net.chainId, 3, 30_000, true, 0, 0, net.subgraphUrl),
      cache(300),
    ),
    new (need("StaticV3SubgraphProvider"))(net.chainId, v3PoolProvider),
  ]);
  // V2 is not on HSKSwap; a provider that finds no V2 pools, as HSKSwap's routing service uses
  const noopV2 = {
    getPools: async () => ({ getPool: () => undefined, getPoolByAddress: () => undefined, getAllPools: () => [] }),
    getPoolAddress: (a: { sortsBefore(b: unknown): boolean }, b: unknown) => {
      const [token0, token1] = a.sortsBefore(b) ? [a, b] : [b, a];
      return { poolAddress: "0x0000000000000000000000000000000000000000", token0, token1 };
    },
  };
  const router = new (need("AlphaRouter"))({
    chainId: net.chainId,
    provider,
    multicall2Provider: multicall,
    v3PoolProvider,
    v3SubgraphProvider,
    v2PoolProvider: noopV2,
    v2Supported: [],
    v4Supported: [],
    mixedSupported: [],
  }) as { route: (...args: unknown[]) => Promise<unknown> };

  return async (tokens, tradeType, amount) => {
    const { Token, CurrencyAmount, TradeType: SdkTradeType, Percent } = m.sdkCore;
    const tIn = new Token(net.chainId, tokens.tokenIn.address, tokens.tokenIn.decimals);
    const tOut = new Token(net.chainId, tokens.tokenOut.address, tokens.tokenOut.decimals);
    const exactIn = tradeType === "EXACT_INPUT";
    const result = (await router.route(
      CurrencyAmount.fromRawAmount(exactIn ? tIn : tOut, amount.toString()),
      exactIn ? tOut : tIn,
      exactIn ? SdkTradeType.EXACT_INPUT : SdkTradeType.EXACT_OUTPUT,
      {
        type: swapType,
        // the router needs a recipient to build calldata; the calldata is never used
        recipient: "0x000000000000000000000000000000000000dEaD",
        slippageTolerance: new Percent(50, 10_000),
        deadline: Math.floor(Date.now() / 1000) + 120,
      },
      { protocols: [m.routerSdk.Protocol.V3] },
    )) as SorResult | null;
    if (result === null) return null;
    return {
      blockNumber: BigInt(result.blockNumber.toString()),
      quote: BigInt(result.quote.quotient.toString()),
      estimatedGasUsed: BigInt(result.estimatedGasUsed.toString()),
      splits: result.route.map((split) => ({
        amount: BigInt(split.amount.quotient.toString()),
        quote: BigInt(split.quote.quotient.toString()),
        route: routeFromSplit(split, tradeType),
      })),
    };
  };
}

interface SorResult {
  readonly blockNumber: { toString(): string };
  readonly quote: { quotient: { toString(): string } };
  readonly estimatedGasUsed: { toString(): string };
  readonly route: readonly SorSplit[];
}

interface SorSplit {
  readonly amount: { quotient: { toString(): string } };
  readonly quote: { quotient: { toString(): string } };
  readonly poolAddresses?: readonly string[];
  readonly poolIdentifiers?: readonly string[];
  readonly tokenPath: readonly { address: string }[];
  readonly route: { pools: readonly { fee: number }[] };
}

function routeFromSplit(split: SorSplit, tradeType: TradeType): Route {
  const addresses = split.poolAddresses ?? split.poolIdentifiers ?? [];
  const path = split.tokenPath.map((t) => getAddress(t.address));
  if (addresses.length + 1 !== path.length)
    throw new Error("the router returned a route whose pools and tokens do not line up");
  // the token path runs from input to output for both trade types
  void tradeType;
  return {
    pools: addresses.map((pool, i) => ({
      pool: getAddress(pool),
      tokenIn: path[i] as Address,
      tokenOut: path[i + 1] as Address,
      fee: (split.route.pools[i] as { fee: number }).fee,
    })),
  };
}
