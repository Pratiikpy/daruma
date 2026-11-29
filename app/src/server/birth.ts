/**
 * The block a contract's code first exists at: a binary search over historical state, which both public RPCs serve.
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

async function search(client: PublicClient, address: Address, head: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = head;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const code = await client.getCode({ address, blockNumber: mid }).catch(() => undefined);
    if (code !== undefined && code !== "0x") hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
