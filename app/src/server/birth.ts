/**
 * The block a contract's code first exists at: a binary search over historical state, which both public RPCs serve,
 * from the deployment's first block when the configuration names it.
 * Found once per chain and address and kept for the process, so the screens that scan a vault's history (desk, limits,
 * proof) share one search instead of each spending about 25 calls of the RPC's allowance on it.
 */
import "server-only";
import type { Address, PublicClient } from "viem";

const found: Map<string, Promise<bigint>> = ((
  globalThis as unknown as { __darumaBirth?: Map<string, Promise<bigint>> }
).__darumaBirth ??= new Map());

export async function birthBlock(client: PublicClient, address: Address, head: bigint): Promise<bigint> {
  const key = `${await client.getChainId()}:${address.toLowerCase()}`;
  let p = found.get(key);
  if (p === undefined) {
    p = search(client, address, head);
    found.set(key, p);
    // a failed search is not kept: the next reader tries again
    p.catch(() => found.delete(key));
  }
  return p;
}

/** The deployment's first block (`DARUMA_FROM_BLOCK`, from its manifest), when the configuration gives it: the search
 *  starts there instead of at genesis. On a fork every block before the fork is served by the chain it copies, so a
 *  search from genesis would send each probe upstream; a live chain is spared about 15 of its 25 calls too. */
export function fromBlock(env: Readonly<Record<string, string | undefined>> = process.env): bigint {
  const v = env.DARUMA_FROM_BLOCK;
  return v !== undefined && /^[0-9]+$/.test(v) ? BigInt(v) : 0n;
}

async function search(client: PublicClient, address: Address, head: bigint): Promise<bigint> {
  let lo = fromBlock() > head ? 0n : fromBlock();
  let hi = head;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const code = await client.getCode({ address, blockNumber: mid }).catch(() => undefined);
    if (code !== undefined && code !== "0x") hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
