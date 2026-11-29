/**
 * The vault's settings as the controls need them, read from the chain at one block: the mandate, a queued loosening,
 * the listed pools, the owner and the signature nonce. A proposal is always made against this, never against a cache.
 */
import "server-only";
import { mandateVaultAbi } from "@daruma/abi";
import { erc20Abi, getAddress, type Address, type PublicClient } from "viem";
import type { Mandate } from "../lib/controls/mandate";
import type { AssetState, VaultState } from "../lib/controls/proposal";
import type { QueuedFacts } from "../lib/controls/queued";

export interface ControlFacts extends VaultState {
  readonly chainId: number;
  readonly vault: Address;
  readonly owner: Address;
  /** The guardian, who may pause, stop an asset and cancel a queued change; null when none is set. */
  readonly guardian: Address | null;
  readonly sigNonce: bigint;
  readonly block: bigint;
  readonly blockTime: number;
  /** The queued loosening and the queued pool in full, for the queued-changes list. */
  readonly pending: Omit<QueuedFacts, "now" | "mandate">;
}

export async function readControlFacts(client: PublicClient, vault: Address, block?: bigint): Promise<ControlFacts> {
  const blockNumber = block ?? (await client.getBlockNumber());
  const v = { address: getAddress(vault), abi: mandateVaultAbi, blockNumber } as const;
  const [
    header,
    chainId,
    quote,
    poolCount,
    nav,
    entriesPaused,
    mandate,
    queued,
    owner,
    sigNonce,
    loosenDelay,
    pool,
    guardian,
  ] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.getChainId(),
    client.readContract({ ...v, functionName: "QUOTE" }),
    client.readContract({ ...v, functionName: "poolCount" }),
    // only an amount-based loss limit needs the vault's valuation, which reverts while a TWAP is unavailable: a
    // pause or a stop must still work then
    client.readContract({ ...v, functionName: "nav" }).catch(() => null),
    client.readContract({ ...v, functionName: "entriesPaused" }),
    client.readContract({ ...v, functionName: "currentMandate" }),
    client.readContract({ ...v, functionName: "queuedMandate" }),
    client.readContract({ ...v, functionName: "owner" }),
    client.readContract({ ...v, functionName: "sigNonce" }),
    client.readContract({ ...v, functionName: "LOOSEN_DELAY" }),
    client.readContract({ ...v, functionName: "pendingPoolState" }),
    client.readContract({ ...v, functionName: "guardian" }),
  ]);
  const erc = (address: Address) => ({ address, abi: erc20Abi, blockNumber }) as const;
  const [quoteSymbol, quoteDecimals] = await Promise.all([
    client.readContract({ ...erc(quote), functionName: "symbol" }),
    client.readContract({ ...erc(quote), functionName: "decimals" }),
  ]);
  const assets: AssetState[] = [];
  for (let i = 0n; i < poolCount; i++) {
    const pool = await client.readContract({ ...v, functionName: "poolList", args: [i] });
    const cfg = await client.readContract({ ...v, functionName: "pools", args: [pool] });
    const symbol = await client.readContract({ ...erc(cfg.asset), functionName: "symbol" });
    assets.push({
      symbol,
      pool: getAddress(pool),
      enabled: cfg.enabled,
      sellOnly: cfg.sellOnly,
      minLiquidity: cfg.minLiquidity,
    });
  }
  const [pending, loosenAt] = queued;
  const [pendingPool, pendingMinLiquidity, poolAt] = pool;
  const poolSymbol = poolAt === 0n ? null : (assets.find((a) => a.pool === getAddress(pendingPool))?.symbol ?? null);
  return {
    chainId,
    vault: v.address,
    owner: getAddress(owner),
    guardian: /^0x0{40}$/i.test(guardian) ? null : getAddress(guardian),
    sigNonce,
    block: blockNumber,
    blockTime: Number(header.timestamp),
    mandate: mandate as Mandate,
    nav,
    quoteDecimals,
    quoteSymbol,
    assets,
    loosenDelay: Number(loosenDelay),
    queued: loosenAt === 0n ? null : { version: pending.version, at: Number(loosenAt) },
    entriesPaused,
    pending: {
      queuedMandate: loosenAt === 0n ? null : { mandate: pending as Mandate, at: Number(loosenAt) },
      queuedPool:
        poolAt === 0n
          ? null
          : {
              pool: getAddress(pendingPool),
              symbol: poolSymbol,
              minLiquidity: pendingMinLiquidity,
              at: Number(poolAt),
            },
    },
  };
}
