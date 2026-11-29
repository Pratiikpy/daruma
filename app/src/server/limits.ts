/**
 * Everything the Limits screen shows, read from HSK Chain at one block (PRODUCT 4.6): the mandate and the vault's own
 * hash of it beside the hash computed here, the vault's tokens with their balances and booked balances, the agent key,
 * the open positions with what closing each would bring now, the pool depth and price history the presets need, and the
 * history of every mandate version from the vault's events.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mandateVaultAbi } from "@daruma/abi";
import { erc20Abi, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { CHAINS } from "../lib/chains";
import { mandateHash, type Mandate } from "../lib/controls/mandate";
import { buildHistory, type HistoryRow } from "../lib/limits/history";
import { buildPresets, type PoolDepth, type Preset } from "../lib/limits/presets";
import { readControlFacts, type ControlFacts } from "./controls";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function token0() view returns (address)",
]);
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

/** The vault's own rule: each block of pool history is two seconds (`VaultAdmin.SECONDS_PER_BLOCK`). */
const SECONDS_PER_BLOCK = 2;
const MAX_TWAP_WINDOW = 1_800;
/** Public RPCs refuse a log range over 5,000 blocks (probed 2026-11-29). */
const LOG_CHUNK = 5_000n;

export interface TokenLine {
  readonly token: Address;
  readonly symbol: string;
  readonly decimals: number;
  readonly balance: bigint;
  /** What the vault's book says it holds; a difference from the balance is a drift the owner should see. */
  readonly booked: bigint;
  /** The owner's own balance of it, for Deposit. */
  readonly ownerBalance: bigint;
  readonly quote: boolean;
}

export interface PositionLine {
  readonly asset: Address;
  readonly symbol: string;
  readonly decimals: number;
  readonly qty: bigint;
  readonly cost: bigint;
  /** What QuoterV2 says selling the whole position would bring now; null when it could not be asked. */
  readonly quoteOut: bigint | null;
  /** `quoteOut` less the mandate's exit slippage: the minimum the owner's exit will accept. */
  readonly minOut: bigint | null;
}

export interface AgentLine {
  readonly key: Address | null;
  readonly expiry: number;
  readonly budget: bigint;
  readonly spent: bigint;
  readonly pendingKey: Address | null;
  readonly changeAt: number;
}

export interface LimitsFacts extends ControlFacts {
  readonly paused: boolean;
  readonly vaultHash: Hex;
  readonly localHash: Hex;
  readonly tokens: readonly TokenLine[];
  readonly positions: readonly PositionLine[];
  readonly agent: AgentLine;
  readonly maxTwapWindow: number;
  readonly presets: readonly Preset[];
  readonly history: readonly HistoryRow[];
  /** The transaction that applied the current version, when the history has it. */
  readonly appliedTx: Hex | null;
  /** Where each contract's verified source can be read, from the deployment record; empty for another vault. */
  readonly sources: Readonly<Record<string, string>>;
}

/** The verified-source links the deployment recorded (`deployments/<chain>.json`), when it deployed this vault. */
function sourceLinks(chainId: number, vault: Address): Record<string, string> {
  try {
    const file = join(process.cwd(), "..", "deployments", `${chainId}.json`);
    const d = JSON.parse(readFileSync(file, "utf8")) as {
      contracts?: { vault?: string };
      sources?: { links?: Record<string, string> };
    };
    if (d.contracts?.vault === undefined || getAddress(d.contracts.vault) !== vault) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.sources?.links ?? {})) {
      const name = k.split(":").pop();
      if (name !== undefined && /^https:\/\//.test(v)) out[name] = v;
    }
    return out;
  } catch {
    return {};
  }
}

const ZERO = /^0x0{40}$/i;

export async function readLimitsFacts(client: PublicClient, vault: Address): Promise<LimitsFacts> {
  const blockNumber = await client.getBlockNumber();
  const f = await readControlFacts(client, vault, blockNumber);
  const v = { address: f.vault, abi: mandateVaultAbi, blockNumber } as const;
  const [paused, vaultHash, agentState, quote] = await Promise.all([
    client.readContract({ ...v, functionName: "paused" }),
    client.readContract({ ...v, functionName: "mandateHash" }),
    client.readContract({ ...v, functionName: "agentState" }),
    client.readContract({ ...v, functionName: "QUOTE" }),
  ]);
  const quoteToken = getAddress(quote);
  const pools = await Promise.all(
    f.assets.map(async (a) => {
      const cfg = await client.readContract({ ...v, functionName: "pools", args: [a.pool] });
      const p = { address: a.pool, abi: POOL_ABI, blockNumber } as const;
      const [slot0, liquidity, fee, token0] = await Promise.all([
        client.readContract({ ...p, functionName: "slot0" }),
        client.readContract({ ...p, functionName: "liquidity" }),
        client.readContract({ ...p, functionName: "fee" }),
        client.readContract({ ...p, functionName: "token0" }),
      ]);
      return { symbol: a.symbol, pool: a.pool, asset: getAddress(cfg.asset), fee, slot0, liquidity, token0 };
    }),
  );
  // independent of each other: read together
  const [tokens, positions, history] = await Promise.all([
    readTokens(
      client,
      f,
      quoteToken,
      pools.map((p) => p.asset),
      blockNumber,
    ),
    readPositions(client, f, quoteToken, pools, blockNumber),
    readHistory(client, f.vault, blockNumber),
  ]);
  const maxTwapWindow = Math.min(MAX_TWAP_WINDOW, ...pools.map((p) => p.slot0[3] * SECONDS_PER_BLOCK));
  const main = pools[0];
  const depth: PoolDepth | null =
    main === undefined
      ? null
      : {
          symbol: main.symbol,
          sqrtPriceX96: main.slot0[0],
          liquidity: main.liquidity,
          fee: main.fee,
          quoteIsToken0: getAddress(main.token0) === quoteToken,
        };
  const current = history.find((r) => r.kind === "applied" && r.version === f.mandate.version);
  const [key, expiry, budget, spent, pendingKey, , , changeAt] = agentState;
  return {
    ...f,
    paused,
    vaultHash,
    localHash: mandateHash(f.mandate),
    tokens,
    positions,
    agent: {
      key: ZERO.test(key) ? null : getAddress(key),
      expiry: Number(expiry),
      budget,
      spent,
      pendingKey: ZERO.test(pendingKey) ? null : getAddress(pendingKey),
      changeAt: Number(changeAt),
    },
    maxTwapWindow,
    presets: buildPresets({
      equity: f.nav,
      quoteDecimals: f.quoteDecimals,
      quoteSymbol: f.quoteSymbol,
      pool: depth,
      maxTwapWindow,
      now: f.blockTime,
    }),
    history,
    appliedTx: current?.kind === "applied" ? current.tx : null,
    sources: sourceLinks(f.chainId, f.vault),
  };
}

async function readTokens(
  client: PublicClient,
  f: ControlFacts,
  quote: Address,
  assets: readonly Address[],
  blockNumber: bigint,
): Promise<TokenLine[]> {
  return Promise.all(
    [quote, ...assets].map(async (token) => {
      const erc = { address: token, abi: erc20Abi, blockNumber } as const;
      const [symbol, decimals, balance, ownerBalance, booked] = await Promise.all([
        client.readContract({ ...erc, functionName: "symbol" }),
        client.readContract({ ...erc, functionName: "decimals" }),
        client.readContract({ ...erc, functionName: "balanceOf", args: [f.vault] }),
        client.readContract({ ...erc, functionName: "balanceOf", args: [f.owner] }),
        client.readContract({
          address: f.vault,
          abi: mandateVaultAbi,
          functionName: "bookBalance",
          args: [token],
          blockNumber,
        }),
      ]);
      return { token, symbol, decimals, balance, booked, ownerBalance, quote: token === quote };
    }),
  );
}

async function readPositions(
  client: PublicClient,
  f: ControlFacts,
  quote: Address,
  pools: readonly { symbol: string; asset: Address; fee: number }[],
  blockNumber: bigint,
): Promise<PositionLine[]> {
  const quoter = CHAINS[f.chainId]?.quoterV2;
  const lines = await Promise.all(
    pools.map(async (p) => {
      const [qty, cost] = await client.readContract({
        address: f.vault,
        abi: mandateVaultAbi,
        functionName: "positions",
        args: [p.asset],
        blockNumber,
      });
      if (qty === 0n) return null;
      const decimals = await client.readContract({ address: p.asset, abi: erc20Abi, functionName: "decimals" });
      let quoteOut: bigint | null = null;
      if (quoter !== undefined) {
        quoteOut = await client
          .simulateContract({
            address: quoter,
            abi: QUOTER_ABI,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn: p.asset, tokenOut: quote, amountIn: qty, fee: p.fee, sqrtPriceLimitX96: 0n }],
            blockNumber,
          })
          .then((r) => r.result[0])
          .catch(() => null);
      }
      const minOut = quoteOut === null ? null : (quoteOut * BigInt(10_000 - f.mandate.exitSlipBps)) / 10_000n;
      return { asset: p.asset, symbol: p.symbol, decimals, qty, cost, quoteOut, minOut };
    }),
  );
  return lines.filter((x): x is PositionLine => x !== null);
}

// ------------------------------------------------------------------------------------------------ history

interface Scan {
  from: bigint;
  to: bigint;
  rows: HistoryRow[];
}

/**
 * The caches behind the screen, kept on `globalThis` as the live service is: Next.js may load this module once per
 * route, and the warm-up at server start and the page must share one scan and one last-good read.
 */
interface Store {
  /** One scan per vault, extended from where it stopped: the history is read once, then only the new blocks. */
  readonly scans: Map<string, Scan>;
  readonly lastGood: Map<string, LimitsFacts>;
  readonly inFlight: Map<string, Promise<LimitsFacts>>;
}
const store: Store = ((globalThis as unknown as { __darumaLimits?: Store }).__darumaLimits ??= {
  scans: new Map(),
  lastGood: new Map(),
  inFlight: new Map(),
});
const { scans } = store;

/** The block the vault's code first exists at: a binary search over historical state, which both RPCs serve. */
async function birthBlock(client: PublicClient, vault: Address, head: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = head;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const code = await client.getCode({ address: vault, blockNumber: mid }).catch(() => undefined);
    if (code !== undefined && code !== "0x") hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

async function readHistory(client: PublicClient, vault: Address, head: bigint): Promise<HistoryRow[]> {
  const key = `${await client.getChainId()}:${vault}`;
  let scan = scans.get(key);
  if (scan === undefined) {
    const from = await birthBlock(client, vault, head);
    scan = { from, to: from - 1n, rows: [] };
  }
  const times = new Map<bigint, number>();
  const timeOf = async (b: bigint): Promise<number> => {
    const t = times.get(b) ?? Number((await client.getBlock({ blockNumber: b })).timestamp);
    times.set(b, t);
    return t;
  };
  const found: HistoryRow[] = [];
  for (let start = scan.to + 1n; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n > head ? head : start + LOG_CHUNK - 1n;
    const logs = await client.getContractEvents({
      address: vault,
      abi: mandateVaultAbi,
      fromBlock: start,
      toBlock: end,
    });
    for (const l of logs) {
      if (l.blockNumber === null || l.transactionHash === null) continue;
      const base = { block: l.blockNumber, tx: l.transactionHash };
      if (l.eventName === "MandateApplied") {
        const a = l.args as { version: bigint; mandateHash: Hex };
        const mandate = (await client
          .readContract({
            address: vault,
            abi: mandateVaultAbi,
            functionName: "currentMandate",
            blockNumber: l.blockNumber,
          })
          .catch(() => null)) as Mandate | null;
        found.push({
          kind: "applied",
          version: a.version,
          hash: a.mandateHash,
          mandate: mandate !== null && mandate.version === a.version ? mandate : null,
          changes: null,
          time: await timeOf(l.blockNumber),
          ...base,
        });
      } else if (l.eventName === "LooseningQueued") {
        const a = l.args as { version: bigint; mandateHash: Hex; at: bigint };
        found.push({
          kind: "queued",
          version: a.version,
          hash: a.mandateHash,
          at: Number(a.at),
          time: await timeOf(l.blockNumber),
          ...base,
        });
      } else if (l.eventName === "LooseningCancelled") {
        const a = l.args as { by: Address };
        found.push({ kind: "cancelled", by: getAddress(a.by), time: await timeOf(l.blockNumber), ...base });
      }
    }
    scan = { from: scan.from, to: end, rows: [...scan.rows, ...found.splice(0)] };
    scans.set(key, scan);
  }
  return buildHistory(scan.rows);
}

/** The last facts read for each vault, shown (and labelled as old) when the chain cannot be read (PRODUCT 9). */
const { lastGood } = store;

export type LimitsRead =
  | { readonly ok: true; readonly facts: LimitsFacts }
  | { readonly ok: false; readonly error: string; readonly last: LimitsFacts | null };

/**
 * How long a page waits for the chain before it shows what it has (PRODUCT 9): longer when there is nothing read yet
 * (a cold read scans the history, about 8 s on the public RPC), shorter when the last limits read can be shown.
 */
export const READ_DEADLINE_MS = 10_000;
export const READ_DEADLINE_WITH_LAST_MS = 4_000;

const { inFlight } = store;

/**
 * One read per vault at a time, which pages asking meanwhile share; a read made at the chain's current head block is
 * reused as it is, so a page is never shown a block older than the latest, a change just made included.
 */
async function sharedRead(client: PublicClient, vault: Address): Promise<LimitsFacts> {
  const last = lastGood.get(vault);
  if (last !== undefined) {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    if (head <= last.block) return last;
  }
  let p = inFlight.get(vault);
  if (p === undefined) {
    p = readLimitsFacts(client, vault)
      .then((f) => {
        lastGood.set(vault, f);
        return f;
      })
      .finally(() => inFlight.delete(vault));
    inFlight.set(vault, p);
  }
  return p;
}

export async function readLimits(
  client: PublicClient,
  vault: Address,
  deadlineMs = lastGood.has(vault) ? READ_DEADLINE_WITH_LAST_MS : READ_DEADLINE_MS,
): Promise<LimitsRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`HSK Chain did not answer within ${deadlineMs / 1_000} s`)), deadlineMs);
  });
  try {
    const facts = await Promise.race([sharedRead(client, vault), late]);
    return { ok: true, facts };
  } catch (e) {
    return { ok: false, error: (e as Error).message.split("\n")[0] ?? "unknown", last: lastGood.get(vault) ?? null };
  } finally {
    clearTimeout(timer);
  }
}

/** Start reading at server start, so the history is scanned before the first visitor asks. */
export function warmLimits(client: PublicClient, vault: Address): void {
  void sharedRead(client, vault).catch(() => undefined);
}
