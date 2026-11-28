// Startup verification, fail closed (research/harvest/CHAIN_LAYER_SPEC.md section 3): every address in the network
// config is checked against the chain before the gateway reports itself ready. Each check is named, so readiness says
// exactly what failed.
import { encodeAbiParameters, getAddress, getCreate2Address, keccak256, type Address } from "viem";
import { erc20Abi, quoterV2Abi, routerAbi, v3FactoryAbi } from "../chain/abis.js";
import type { BlockRef, ChainClient } from "../chain/client.js";

/** Uniswap V3's pool init code hash; HSKSwap's pools are created with the same (E1 probe P8). */
export const POOL_INIT_CODE_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54" as const;

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface Readiness {
  readonly ready: boolean;
  readonly at: BlockRef;
  readonly checks: readonly Check[];
  readonly blockTimeMs: {
    readonly mean: number;
    readonly median: number;
    readonly p95: number;
    readonly samples: number;
  } | null;
}

/** The address a V3 factory deploys a pool to, computed as the SDK's `computePoolAddress` does. */
export function computePoolAddress(factory: Address, tokenA: Address, tokenB: Address, fee: number): Address {
  const [token0, token1] = tokenA.toLowerCase() < tokenB.toLowerCase() ? [tokenA, tokenB] : [tokenB, tokenA];
  const salt = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [token0, token1, fee]),
  );
  return getCreate2Address({ from: factory, salt, bytecodeHash: POOL_INIT_CODE_HASH });
}

/** Mean and 95th percentile of the gaps between `samples` consecutive blocks ending at `at`. */
export function blockTimeStats(timestamps: readonly bigint[]): {
  mean: number;
  median: number;
  p95: number;
  samples: number;
} {
  if (timestamps.length < 2) throw new Error("block time needs at least two blocks");
  const sorted = [...timestamps].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const gaps = sorted.slice(1).map((t, i) => Number(t - (sorted[i] as bigint)) * 1000);
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  const ordered = [...gaps].sort((x, y) => x - y);
  const p95 = ordered[Math.min(ordered.length - 1, Math.ceil(0.95 * ordered.length) - 1)] as number;
  // the median is what timings use: one long gap (a halt, a test's time warp) must not slow every timer
  const median = ordered[Math.floor(ordered.length / 2)] as number;
  return { mean, median, p95, samples: gaps.length };
}

async function run(name: string, body: () => Promise<string>): Promise<Check> {
  try {
    return { name, ok: true, detail: await body() };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error) };
  }
}

function same(x: Address, y: Address): boolean {
  return getAddress(x) === getAddress(y);
}

/** Every startup check against the chain at one head block. */
export async function verifyNetwork(client: ChainClient, blockSamples = 50): Promise<Readiness> {
  const net = client.net;
  const c = net.contracts;
  const at = await client.head();
  const read = <T>(
    address: Address,
    abi: readonly unknown[],
    functionName: string,
    args: readonly unknown[] = [],
  ): Promise<T> =>
    client.public.readContract({ address, abi, functionName, args, blockNumber: at.number } as never) as Promise<T>;

  let blockTimeMs: Readiness["blockTimeMs"] = null;
  const checks: Check[] = [];
  checks.push(
    await run("chain id", async () => {
      const id = await client.public.getChainId();
      if (id !== net.chainId) throw new Error(`the RPC serves chain ${id}, the config is for ${net.chainId}`);
      return `chain ${id}`;
    }),
  );
  checks.push(
    await run("code at every contract", async () => {
      const missing: string[] = [];
      for (const [name, address] of Object.entries(c)) {
        const code = await client.public.getCode({ address, blockNumber: at.number });
        if (code === undefined || code === "0x") missing.push(name);
      }
      if (missing.length > 0) throw new Error(`no code at ${missing.join(", ")}`);
      return `${Object.keys(c).length} contracts have code`;
    }),
  );
  checks.push(
    await run("router and quoter wiring", async () => {
      const wiring: [string, Address, Address][] = [
        ["router.factory", await read<Address>(c.swapRouter02, routerAbi, "factory"), c.v3Factory],
        ["router.WETH9", await read<Address>(c.swapRouter02, routerAbi, "WETH9"), c.weth9],
        ["quoter.factory", await read<Address>(c.quoterV2, quoterV2Abi, "factory"), c.v3Factory],
        ["quoter.WETH9", await read<Address>(c.quoterV2, quoterV2Abi, "WETH9"), c.weth9],
      ];
      const wrong = wiring.filter(([, got, want]) => !same(got, want)).map(([n, got]) => `${n} is ${got}`);
      if (wrong.length > 0) throw new Error(wrong.join("; "));
      return "router and quoter point at the factory and WHSK";
    }),
  );
  checks.push(
    await run("pools from the factory", async () => {
      const wrong: string[] = [];
      for (const p of net.pools) {
        const named = await read<Address>(c.v3Factory, v3FactoryAbi, "getPool", [p.token0, p.token1, p.fee]);
        if (!same(named, p.address)) wrong.push(`${p.address}: the factory names ${named}`);
        const computed = computePoolAddress(c.v3Factory, p.token0, p.token1, p.fee);
        if (!same(computed, p.address)) wrong.push(`${p.address}: computed ${computed} (SOR_INIT_CODE_HASH_MISMATCH)`);
      }
      if (wrong.length > 0) throw new Error(wrong.join("; "));
      return `${net.pools.length} pools confirmed by getPool and by address computation`;
    }),
  );
  checks.push(
    await run("token decimals", async () => {
      const wrong: string[] = [];
      for (const t of Object.values(net.tokens)) {
        const d = Number(await read<number>(t.address, erc20Abi, "decimals"));
        if (d !== t.decimals) wrong.push(`${t.symbol} reports ${d}, the config says ${t.decimals}`);
      }
      if (wrong.length > 0) throw new Error(wrong.join("; "));
      return `${Object.keys(net.tokens).length} tokens report the configured decimals`;
    }),
  );
  checks.push(
    await run("safe and finalized tags", async () => {
      const safe = await client.block("safe");
      const final = await client.block("finalized");
      return `safe trails by ${at.number - safe.number} blocks, finalized by ${at.number - final.number}`;
    }),
  );
  checks.push(
    await run("block time", async () => {
      const stamps: bigint[] = [];
      for (let n = at.number - BigInt(blockSamples); n <= at.number; n++)
        stamps.push((await client.block(n)).timestamp);
      blockTimeMs = blockTimeStats(stamps);
      return `median ${blockTimeMs.median} ms, mean ${blockTimeMs.mean} ms, p95 ${blockTimeMs.p95} ms over ${blockTimeMs.samples} blocks`;
    }),
  );
  return { ready: checks.every((x) => x.ok), at, checks, blockTimeMs };
}
