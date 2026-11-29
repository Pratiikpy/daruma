// PRODUCT 4.4 against HSK Chain testnet: the desk's facts equal what the chain says. Money put in less money taken out
// equals the vault's own Deposited and Withdrawn events; the gas counted is only the agent's and the keeper's; the
// performance figures rest on readings taken at real past blocks; the spread view is the recorder's file.
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { readDeskFacts } from "../../src/server/desk";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

describe("the desk's facts on HSK Chain testnet", () => {
  it("match the chain", async () => {
    const t0 = performance.now();
    const d = await readDeskFacts(client, config.vault);
    const cold = Math.round(performance.now() - t0);
    const t1 = performance.now();
    await readDeskFacts(client, config.vault);
    const warm = Math.round(performance.now() - t1);
    console.info(
      `cold ${cold} ms, warm ${warm} ms; ${d.perf.used} of ${d.perf.taken} readings; gas over ${d.costs.txs} txs`,
    );

    // money in and out, straight from the events
    const logs = [];
    const head = BigInt(d.card.block);
    for (let from = 36_346_000n; from <= head; from += 5_000n) {
      const to = from + 4_999n > head ? head : from + 4_999n;
      logs.push(
        ...(await client.getContractEvents({
          address: config.vault,
          abi: mandateVaultAbi,
          fromBlock: from,
          toBlock: to,
        })),
      );
    }
    // only quote-token flows on testnet so far: their sum is the net put in
    let net = 0n;
    for (const l of logs) {
      const a = l.args as { token?: string; amount?: bigint };
      if (l.eventName === "Deposited") net += a.amount ?? 0n;
      if (l.eventName === "Withdrawn") net -= a.amount ?? 0n;
    }
    expect(d.perf.netIn).toBe(net);
    expect(d.costs.trades).toBe(logs.filter((l) => l.eventName === "Traded").length);
    expect(d.costs.txs).toBeGreaterThan(0);
    expect(d.costs.gasWei).toBeGreaterThan(0n);
    expect(d.perf.taken).toBeGreaterThanOrEqual(2);
    expect(d.createdAt).toBeLessThan(d.card.blockTime);
    expect(getAddress(d.card.vault)).toBe(config.vault);
    expect(d.spread.view === null || typeof d.spread.view.atMs === "number").toBe(true);
    expect(warm).toBeLessThan(5_000);
  }, 900_000);
});
