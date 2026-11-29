// Z1 against HSK Chain testnet: the proof reader's figures equal the decision book's own views at the block it read,
// and a book with no decisions reads as exactly that.
import { describe, expect, it } from "vitest";
import { decisionBookAbi } from "@daruma/abi";
import { readProofFacts } from "../../src/server/proof";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

describe("the proof reader on the testnet vault", () => {
  it("reads the book's count, calibration and tier as the book itself returns them at the block", async () => {
    const f = await readProofFacts(client, config.vault);
    const at = { address: f.book, abi: decisionBookAbi, blockNumber: f.block } as const;
    const [count, cal, tier, cold] = await Promise.all([
      client.readContract({ ...at, functionName: "count" }),
      client.readContract({ ...at, functionName: "calibration" }),
      client.readContract({ ...at, functionName: "sizeTierBps" }),
      client.readContract({ ...at, functionName: "coldStartTierBps" }),
    ]);
    expect(f.count).toBe(Number(count));
    expect([f.brierBps, f.covered, f.settledTotal]).toEqual(cal.map(Number));
    expect(f.sizeTierBps).toBe(Number(tier));
    expect(f.coldStartTierBps).toBe(Number(cold));
    expect(f.decisions).toHaveLength(Math.min(f.count, 50));
    if (f.count === 0) {
      expect(f.oldestOpen).toBeNull();
      expect(f.trades + f.refusals).toBe(0);
    }
  }, 180_000);
});
