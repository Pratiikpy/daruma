// Discovery finds pools from the factory's own logs: the window that holds the WHSK/USDT pool's creation, a page the
// RPC refuses halved until it is accepted, a resumed scan that adds to the index, and agreement with the subgraph
// on the pools in that window.
import { describe, expect, it } from "vitest";
import { createChainClient } from "../../src/chain/client.js";
import { MAINNET } from "../../src/config/networks.js";
import { scanPools } from "../../src/discovery/pools.js";

const FROM = 17_712_000n;
const TO = 17_716_000n;

describe("pool discovery on mainnet", () => {
  it("finds the pools created in a window, each confirmed by the factory", async () => {
    const client = createChainClient({ ...MAINNET, factoryDeployBlock: FROM });
    const idx = await scanPools(client, null, { toBlock: TO });
    const found = idx.pools.map((p) => p.address);
    expect(found).toContain("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
    expect(found).toContain("0x9D5efE39D8f72aF6289b912d5ADEFCb0d5aDc2e6");
    expect(idx.scannedTo).toBe(TO.toString());
    const whsk = idx.pools.find((p) => p.address === "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
    expect(whsk).toMatchObject({ fee: 3000, tickSpacing: 60, createdAt: "17714162" });
  }, 120_000);

  it("halves a page the RPC refuses until the RPC accepts it", async () => {
    const pages: bigint[] = [];
    // 40,000 blocks a page is refused ("block range too large"); the scan must still complete
    const client = createChainClient({ ...MAINNET, factoryDeployBlock: FROM, maxLogRange: 40_000n });
    const idx = await scanPools(client, null, {
      toBlock: FROM + 39_999n,
      onPage: (p) => pages.push(p.to - p.from + 1n),
    });
    expect(pages.every((n) => n < 10_000n)).toBe(true);
    expect(idx.pools.map((p) => p.address)).toContain("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
  }, 300_000);

  it("resumes from where the index stopped and adds to it", async () => {
    const client = createChainClient({ ...MAINNET, factoryDeployBlock: FROM });
    const first = await scanPools(client, null, { toBlock: 17_713_000n });
    expect(first.pools.map((p) => p.address)).toContain("0x9D5efE39D8f72aF6289b912d5ADEFCb0d5aDc2e6");
    expect(first.pools.map((p) => p.address)).not.toContain("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
    const pages: bigint[] = [];
    const second = await scanPools(client, first, { toBlock: TO, onPage: (p) => pages.push(p.from) });
    expect(pages[0]).toBe(17_713_001n);
    expect(second.pools.map((p) => p.address)).toContain("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
    expect(second.pools.length).toBeGreaterThan(first.pools.length);
  }, 120_000);

  it("agrees with HSKSwap's subgraph on every pool the subgraph names", async () => {
    const res = await fetch(MAINNET.subgraphUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ v3Pools(first: 1000) { id } }" }),
    });
    const body = (await res.json()) as { data: { v3Pools: { id: string }[] } };
    const subgraph = new Set(body.data.v3Pools.map((p) => p.id.toLowerCase()));
    const client = createChainClient({ ...MAINNET, factoryDeployBlock: FROM });
    const idx = await scanPools(client, null, { toBlock: TO });
    for (const p of idx.pools) expect(subgraph.has(p.address.toLowerCase())).toBe(true);
  }, 120_000);
});
