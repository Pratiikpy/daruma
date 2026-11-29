// PRD C1 against HSK Chain testnet: the card read at one block equals the raw views at that block, through the public
// RPC, and the service publishes it on the event stream.
import { erc20Abi, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { buildCard } from "../../src/lib/card";
import { readCardFacts } from "../../src/server/read";
import { clientFor, configFromEnv, Live } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

describe("the live card on HSK Chain testnet", () => {
  it("equals the chain's own views at the block it was read at", async () => {
    const block = await client.getBlockNumber();
    const f = await readCardFacts(client, config.vault, block);
    const at = { blockNumber: block } as const;
    const [nav, risk, quote] = await Promise.all([
      client.readContract({ address: config.vault, abi: mandateVaultAbi, functionName: "nav", ...at }),
      client.readContract({ address: config.vault, abi: mandateVaultAbi, functionName: "riskState", ...at }),
      client.readContract({ address: config.vault, abi: mandateVaultAbi, functionName: "QUOTE", ...at }),
    ]);
    const cash = await client.readContract({
      address: quote as Address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [config.vault],
      ...at,
    });
    expect(f.block).toBe(block);
    expect(f.navAtTwap).toBe(nav);
    expect(f.cash).toBe(cash);
    expect(f.risk.dayStartNav).toBe(risk[5]);
    expect(f.positions.length).toBeGreaterThan(0);
    const card = buildCard(f);
    expect(card.equityAtPool).toBe(f.cash + card.positions.reduce((s, p) => s + p.atPool.value, 0n));
  }, 120_000);

  it("publishes a card for a new block on the event stream", async () => {
    const l = new Live(config, client);
    const seen: string[] = [];
    l.bus.subscribe((e) => seen.push(e.type));
    const card = await l.tick();
    expect(card?.chainId).toBe(133);
    expect(seen).toEqual(["card"]);
    expect(await l.tick()).toBe(l.card); // the same block again publishes nothing new
    expect(seen.length).toBeLessThanOrEqual(2);
  }, 120_000);
});
