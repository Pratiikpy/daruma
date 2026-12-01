/**
 * Every transaction simulated on a copy of the chain before it is signed (PRD P7). The node runs the exact call in a
 * simulated block on top of the head (`eth_simulateV1`, served by HSK Chain's op-reth on both networks), and returns
 * its logs. The engine then checks what the call would actually do to the vault's money, not only that it would not
 * revert:
 *
 * - a swap may send only its input token, at most `amountIn`, and only to the pool it names; it must receive at least
 *   `minOut` of the other token from that pool;
 * - a stop-out may send only the asset, at most `maxSliceIn`, to the asset's pool, and must receive the quote token;
 * - every other call (commit, reveal, settle, reference write, heartbeat, checkpoint, anchor, pause, tighten) may move
 *   nothing out of the vault at all, in any token or in HSK itself.
 *
 * Anything else is refused before a nonce is spent: a route through another pool, a token the trade does not name, an
 * output below the floor, a transfer to a third address, or a call that does not succeed.
 */
import { type Address, type Hex, decodeEventLog, getAddress, parseAbi } from "viem";
import type { Terms } from "./calls.js";

/** How `traceTransfers` reports a native HSK transfer: an ERC-20 Transfer log from this address. */
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

export interface SimLog {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

export interface SimCall {
  readonly status: Hex;
  readonly gasUsed: Hex;
  readonly returnData: Hex;
  readonly logs: readonly SimLog[];
  readonly error?: { readonly message?: string; readonly data?: Hex };
}

/** What the call is allowed to do to the vault's balances. */
export type Expectation =
  | { readonly kind: "none" }
  | {
      readonly kind: "swap";
      readonly pool: Address;
      readonly tokenIn: Address;
      readonly tokenOut: Address;
      readonly maxIn: bigint;
      readonly minOut: bigint;
    };

export interface Flow {
  readonly token: Address;
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
}

export type Verdict =
  | {
      readonly ok: true;
      readonly gasUsed: bigint;
      readonly flows: readonly Flow[];
      readonly sent: bigint;
      readonly received: bigint;
    }
  | { readonly ok: false; readonly reason: string; readonly flows: readonly Flow[] };

const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Every token movement in the simulated call, native HSK included. */
export function flowsOf(logs: readonly SimLog[]): Flow[] {
  const out: Flow[] = [];
  for (const log of logs) {
    try {
      const e = decodeEventLog({ abi: TRANSFER, topics: log.topics as [Hex, ...Hex[]], data: log.data });
      out.push({
        token: getAddress(log.address),
        from: getAddress(e.args.from),
        to: getAddress(e.args.to),
        value: e.args.value,
      });
    } catch {
      // not an ERC-20 Transfer (an ERC-721 Transfer has a fourth topic and is not decoded here): not a token flow
    }
  }
  return out;
}

/** The judgement, from the simulated call alone: pure, so every case can be tested. */
export function judgeSimulation(call: SimCall, vault: Address, expect: Expectation): Verdict {
  const flows = flowsOf(call.logs);
  if (call.status !== "0x1") {
    const why = call.error?.message ?? (call.returnData && call.returnData !== "0x" ? call.returnData : "reverted");
    return { ok: false, reason: `the call fails in simulation: ${why}`, flows };
  }
  const out = flows.filter((f) => eq(f.from, vault) && f.value > 0n);
  const into = flows.filter((f) => eq(f.to, vault) && f.value > 0n);
  if (expect.kind === "none") {
    if (out.length) {
      const f = out[0] as Flow;
      return { ok: false, reason: `it would move ${f.value} of ${f.token} out of the vault to ${f.to}`, flows };
    }
    return { ok: true, gasUsed: BigInt(call.gasUsed), flows, sent: 0n, received: 0n };
  }
  const stray = out.find((f) => !eq(f.token, expect.tokenIn) || !eq(f.to, expect.pool));
  if (stray) {
    return {
      ok: false,
      reason: `it would send ${stray.value} of ${stray.token} to ${stray.to}, not the trade's input to its pool`,
      flows,
    };
  }
  const sent = out.reduce((s, f) => s + f.value, 0n);
  if (sent > expect.maxIn) return { ok: false, reason: `it would spend ${sent}, more than ${expect.maxIn}`, flows };
  const received = into
    .filter((f) => eq(f.token, expect.tokenOut) && eq(f.from, expect.pool))
    .reduce((s, f) => s + f.value, 0n);
  if (received < expect.minOut) {
    return {
      ok: false,
      reason: `it would receive ${received} of ${expect.tokenOut}, below the floor ${expect.minOut}`,
      flows,
    };
  }
  return { ok: true, gasUsed: BigInt(call.gasUsed), flows, sent, received };
}

/** Facts the expectation needs that the terms do not carry: the vault's quote token and each pool's asset. */
export interface VaultView {
  quote(): Promise<Address>;
  assetOf(pool: Address): Promise<Address>;
  poolOf(asset: Address): Promise<Address>;
}

export async function expectationFor(t: Terms, v: VaultView): Promise<Expectation> {
  if (t.kind === "swap") {
    const [quote, asset] = await Promise.all([v.quote(), v.assetOf(t.trade.pool)]);
    const [tokenIn, tokenOut] = t.trade.buy ? [quote, asset] : [asset, quote];
    return { kind: "swap", pool: t.trade.pool, tokenIn, tokenOut, maxIn: t.trade.amountIn, minOut: t.trade.minOut };
  }
  if (t.kind === "ruleFill") {
    const [quote, asset] = await Promise.all([v.quote(), v.assetOf(t.rule.pool)]);
    const [tokenIn, tokenOut] = t.rule.buy ? [quote, asset] : [asset, quote];
    return { kind: "swap", pool: t.rule.pool, tokenIn, tokenOut, maxIn: t.amountIn, minOut: t.minOut };
  }
  if (t.kind === "stopOut") {
    const [quote, pool] = await Promise.all([v.quote(), v.poolOf(t.asset)]);
    // the vault sets its own floor for a stop; the engine asks only that something comes back for what it sells
    return { kind: "swap", pool, tokenIn: t.asset, tokenOut: quote, maxIn: t.maxSliceIn, minOut: 1n };
  }
  return { kind: "none" };
}

/** The node's simulation of one call at a block, with every transfer traced. */
export interface Simulator {
  simulate(call: { from: Address; to: Address; data: Hex }, block: bigint): Promise<SimCall>;
}

export function rpcSimulator(request: (method: string, params: unknown[]) => Promise<unknown>): Simulator {
  return {
    async simulate(call, block) {
      const res = (await request("eth_simulateV1", [
        { blockStateCalls: [{ calls: [call] }], validation: false, traceTransfers: true },
        `0x${block.toString(16)}`,
      ])) as { calls: SimCall[] }[];
      const first = res[0]?.calls[0];
      if (!first) throw new Error("eth_simulateV1 returned no call");
      return first;
    },
  };
}
