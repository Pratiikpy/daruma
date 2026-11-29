/**
 * The live card's facts, read from HSK Chain at one block: the vault, each listed pool's position and price, and the
 * world reference the vault itself reads. Nothing comes from the agent or the keeper, so the card shows what the chain
 * shows even when they are down.
 */
import "server-only";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { erc20Abi, getAddress, parseAbi, type Address, type PublicClient } from "viem";
import type { CardFacts, PositionFacts } from "../lib/card";

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

export async function readCardFacts(client: PublicClient, vault: Address, block?: bigint): Promise<CardFacts> {
  const blockNumber = block ?? (await client.getBlockNumber());
  const at = { blockNumber } as const;
  const v = { address: getAddress(vault), abi: mandateVaultAbi, ...at } as const;
  const [
    header,
    chainId,
    quote,
    feed,
    poolCount,
    nav,
    paused,
    entriesPaused,
    mandate,
    risk,
    owner,
    guardian,
    agent,
    why,
  ] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.getChainId(),
    client.readContract({ ...v, functionName: "QUOTE" }),
    client.readContract({ ...v, functionName: "REFERENCE" }),
    client.readContract({ ...v, functionName: "poolCount" }),
    // the vault's valuation reverts while a held asset's TWAP is unavailable; the card shows the rest without it
    client.readContract({ ...v, functionName: "nav" }).catch(() => null),
    client.readContract({ ...v, functionName: "paused" }),
    client.readContract({ ...v, functionName: "entriesPaused" }),
    client.readContract({ ...v, functionName: "currentMandate" }),
    client.readContract({ ...v, functionName: "riskState" }),
    client.readContract({ ...v, functionName: "owner" }),
    client.readContract({ ...v, functionName: "guardian" }),
    client.readContract({ ...v, functionName: "agentState" }),
    client.readContract({ ...v, functionName: "entriesPausedReason" }),
  ]);
  const agentGas = await client.getBalance({ address: agent[0], blockNumber });
  const erc = (address: Address) => ({ address, abi: erc20Abi, ...at }) as const;
  const [quoteSymbol, quoteDecimals, cash] = await Promise.all([
    client.readContract({ ...erc(quote), functionName: "symbol" }),
    client.readContract({ ...erc(quote), functionName: "decimals" }),
    client.readContract({ ...erc(quote), functionName: "balanceOf", args: [v.address] }),
  ]);
  const positions: PositionFacts[] = [];
  for (let i = 0n; i < poolCount; i++) {
    const pool = await client.readContract({ ...v, functionName: "poolList", args: [i] });
    const cfg = await client.readContract({ ...v, functionName: "pools", args: [pool] });
    const [pos, symbol, decimals, slot0, ref] = await Promise.all([
      client.readContract({ ...v, functionName: "positions", args: [cfg.asset] }),
      client.readContract({ ...erc(cfg.asset), functionName: "symbol" }),
      client.readContract({ ...erc(cfg.asset), functionName: "decimals" }),
      client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0", ...at }),
      client.readContract({ address: feed, abi: referenceFeedAbi, functionName: "read", args: [pool], ...at }),
    ]);
    positions.push({
      asset: getAddress(cfg.asset),
      symbol,
      assetDecimals: decimals,
      assetIsToken0: cfg.assetIsToken0,
      pool: getAddress(pool),
      qty: pos[0],
      cost: pos[1],
      poolTick: slot0[1],
      worldTick: ref[0],
      worldFresh: ref[2],
    });
  }
  return {
    chainId,
    vault: v.address,
    block: blockNumber,
    blockTime: Number(header.timestamp),
    quoteSymbol,
    quoteDecimals,
    cash,
    navAtTwap: nav,
    paused,
    entriesPaused,
    positions,
    mandate: {
      maxTradesPerDay: mandate.maxTradesPerDay,
      dailyNotionalQuote: mandate.dailyNotionalQuote,
      dailyCostQuote: mandate.dailyCostQuote,
      dailyLossBps: mandate.dailyLossBps,
      expiry: Number(mandate.expiry),
      maxTradeQuote: mandate.maxTradeQuote,
      stopLossBps: mandate.stopLossBps,
      heartbeatTimeout: mandate.heartbeatTimeout,
    },
    roles: {
      owner: getAddress(owner),
      guardian: /^0x0{40}$/i.test(guardian) ? null : getAddress(guardian),
      agent: getAddress(agent[0]),
      agentExpiry: Number(agent[1]),
      agentGas,
      // bytes32 text, NUL-padded
      entriesPausedReason: Buffer.from(why.slice(2), "hex").toString("utf8").replace(/\0+$/, ""),
    },
    risk: {
      day: Number(risk[0]),
      dayTrades: risk[3],
      dayNotional: risk[1],
      dayCost: risk[2],
      dayStartNav: risk[5],
      ladderStep: risk[8],
      lastHeartbeat: Number(risk[10]),
    },
  };
}
