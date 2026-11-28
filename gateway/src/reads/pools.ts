// Pool and token state at one pinned block, batched through Multicall3 (one `eth_call` per batch), every value a
// bigint. A pin is re-checked after the reads: if the block at that height changed hash meanwhile, the reads are from
// a block that is no longer canonical and the caller is told so.
import { getAddress, hexToString, keccak256, type Address } from "viem";
import { erc20Abi, erc20Bytes32Abi, v3PoolAbi } from "../chain/abis.js";
import type { BlockRef, ChainClient } from "../chain/client.js";

export class ReorgedError extends Error {
  constructor(
    readonly pin: BlockRef,
    readonly nowHash: string,
  ) {
    super(`REORGED: block ${pin.number} was ${pin.hash}, is now ${nowHash}`);
  }
}

/** Refuse reads whose block left the canonical chain while they ran. */
export async function confirmPin(client: ChainClient, pin: BlockRef): Promise<void> {
  const now = await client.block(pin.number);
  if (now.hash !== pin.hash) throw new ReorgedError(pin, now.hash);
}

export interface PoolState {
  readonly address: Address;
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
  readonly tickSpacing: number;
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  readonly observationIndex: number;
  readonly observationCardinality: number;
  readonly observationCardinalityNext: number;
  readonly unlocked: boolean;
  readonly liquidity: bigint;
  readonly balance0: bigint;
  readonly balance1: bigint;
}

/** Everything a pool reports about itself and what it holds, at `pin`. */
export async function readPools(client: ChainClient, pin: BlockRef, pools: readonly Address[]): Promise<PoolState[]> {
  if (pools.length === 0) return [];
  const PER_POOL = 6;
  const first = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: false,
    contracts: pools.flatMap((address) => [
      { address, abi: v3PoolAbi, functionName: "slot0" } as const,
      { address, abi: v3PoolAbi, functionName: "liquidity" } as const,
      { address, abi: v3PoolAbi, functionName: "token0" } as const,
      { address, abi: v3PoolAbi, functionName: "token1" } as const,
      { address, abi: v3PoolAbi, functionName: "fee" } as const,
      { address, abi: v3PoolAbi, functionName: "tickSpacing" } as const,
    ]),
  });
  const parts = pools.map((address, i) => {
    const slice = first.slice(i * PER_POOL, (i + 1) * PER_POOL);
    const [slot0, liquidity, token0, token1, fee, tickSpacing] = slice as [
      readonly [bigint, number, number, number, number, number, boolean],
      bigint,
      Address,
      Address,
      number,
      number,
    ];
    return { address, slot0, liquidity, token0, token1, fee, tickSpacing };
  });
  const balances = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: false,
    contracts: parts.flatMap((p) => [
      { address: p.token0, abi: erc20Abi, functionName: "balanceOf", args: [p.address] } as const,
      { address: p.token1, abi: erc20Abi, functionName: "balanceOf", args: [p.address] } as const,
    ]),
  });
  return parts.map((p, i) => ({
    address: getAddress(p.address),
    token0: getAddress(p.token0),
    token1: getAddress(p.token1),
    fee: p.fee,
    tickSpacing: p.tickSpacing,
    sqrtPriceX96: p.slot0[0],
    tick: p.slot0[1],
    observationIndex: p.slot0[2],
    observationCardinality: p.slot0[3],
    observationCardinalityNext: p.slot0[4],
    unlocked: p.slot0[6],
    liquidity: p.liquidity,
    balance0: balances[2 * i] as bigint,
    balance1: balances[2 * i + 1] as bigint,
  }));
}

export interface TokenInfo {
  readonly address: Address;
  readonly decimals: number;
  readonly symbol: string;
  readonly name: string;
  readonly codeHash: `0x${string}`;
}

/** A `bytes32` symbol or name, as old tokens return, read as text up to the first zero byte. */
export function bytes32Text(value: `0x${string}`): string {
  return hexToString(value, { size: 32 }).replace(/\0+$/, "");
}

/** Decimals, symbol, name and code hash of each token at `pin`. A token that does not answer `decimals` is refused. */
export async function readTokens(client: ChainClient, pin: BlockRef, tokens: readonly Address[]): Promise<TokenInfo[]> {
  if (tokens.length === 0) return [];
  const results = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: true,
    contracts: tokens.flatMap((address) => [
      { address, abi: erc20Abi, functionName: "decimals" } as const,
      { address, abi: erc20Abi, functionName: "symbol" } as const,
      { address, abi: erc20Abi, functionName: "name" } as const,
    ]),
  });
  return Promise.all(
    tokens.map(async (address, i) => {
      const [dec, sym, nam] = [results[3 * i], results[3 * i + 1], results[3 * i + 2]];
      if (dec === undefined || dec.status !== "success")
        throw new Error(`UNKNOWN_TOKEN: ${address} does not answer decimals()`);
      const symbol = sym?.status === "success" ? String(sym.result) : await readBytes32(client, pin, address, "symbol");
      const name = nam?.status === "success" ? String(nam.result) : await readBytes32(client, pin, address, "name");
      const code = await client.public.getCode({ address, blockNumber: pin.number });
      if (code === undefined || code === "0x") throw new Error(`UNKNOWN_TOKEN: ${address} has no code`);
      return {
        address: getAddress(address),
        decimals: Number(dec.result),
        symbol,
        name,
        codeHash: keccak256(code),
      };
    }),
  );
}

async function readBytes32(
  client: ChainClient,
  pin: BlockRef,
  address: Address,
  functionName: "symbol" | "name",
): Promise<string> {
  try {
    const raw = await client.public.readContract({
      address,
      abi: erc20Bytes32Abi,
      functionName,
      blockNumber: pin.number,
    });
    return bytes32Text(raw);
  } catch {
    return "";
  }
}

/** Balances of `owner` in each token at `pin`, one batch. */
export async function readBalances(
  client: ChainClient,
  pin: BlockRef,
  owner: Address,
  tokens: readonly Address[],
): Promise<bigint[]> {
  if (tokens.length === 0) return [];
  const r = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: false,
    contracts: tokens.map((address) => ({ address, abi: erc20Abi, functionName: "balanceOf", args: [owner] }) as const),
  });
  return r as bigint[];
}

/** Allowances from `owner` to `spender` in each token at `pin`, one batch. */
export async function readAllowances(
  client: ChainClient,
  pin: BlockRef,
  owner: Address,
  spender: Address,
  tokens: readonly Address[],
): Promise<bigint[]> {
  if (tokens.length === 0) return [];
  const r = await client.public.multicall({
    blockNumber: pin.number,
    allowFailure: false,
    contracts: tokens.map(
      (address) => ({ address, abi: erc20Abi, functionName: "allowance", args: [owner, spender] }) as const,
    ),
  });
  return r as bigint[];
}
