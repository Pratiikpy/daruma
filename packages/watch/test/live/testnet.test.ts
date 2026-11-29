/**
 * The watcher against the real testnet deployment (`deployments/133.json`), through the public RPC only: the facts it
 * reads must equal the raw views at the same block, and its judgement must follow from them.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mandateVaultAbi, referenceFeedAbi } from "@daruma/abi";
import { createPublicClient, defineChain, http, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { judge, readFacts } from "../../src/index.js";

const RPC = process.env.WATCH_RPC_URL ?? "https://testnet.hsk.xyz";
const deployment = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../deployments/133.json", import.meta.url)), "utf8"),
) as {
  contracts: { vault: Address; feed: Address };
};
const chain = defineChain({
  id: 133,
  name: "HSK Chain testnet",
  nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const client = createPublicClient({ chain, transport: http(RPC, { retryCount: 6, retryDelay: 2_000 }) });

describe("the watcher on HSK Chain testnet", () => {
  it("reads the deployed vault, and every fact equals the raw view at the same block", async () => {
    const block = await client.getBlockNumber();
    const f = await readFacts(client, deployment.contracts.vault, block);
    expect(f.chainId).toBe(133);
    expect(f.block).toBe(block);
    const risk = await client.readContract({
      address: deployment.contracts.vault,
      abi: mandateVaultAbi,
      functionName: "riskState",
      blockNumber: block,
    });
    expect(f.lastHeartbeat).toBe(Number(risk[10]));
    expect(f.pools.length).toBeGreaterThan(0);
    for (const p of f.pools) {
      const [, updatedAt, fresh] = await client.readContract({
        address: deployment.contracts.feed,
        abi: referenceFeedAbi,
        functionName: "read",
        args: [p.pool as Address],
        blockNumber: block,
      });
      expect(p.referenceUpdatedAt).toBe(updatedAt === 0n ? null : Number(updatedAt));
      // the feed's own freshness and the watcher's judgement agree
      expect(judge(f).keeper.staleReferences.includes(p.pool)).toBe(p.enabled && !fresh);
    }
    const s = judge(f);
    expect(s.header.startsWith(`HSK Chain 133 · block ${block.toLocaleString("en-US")} · `)).toBe(true);
    expect(s.agent.lastHeartbeatAge).toBe(f.lastHeartbeat ? Math.max(0, f.blockTime - f.lastHeartbeat) : null);
  }, 120_000);
});
