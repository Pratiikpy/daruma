// PRODUCT 4.6 against HSK Chain testnet: the Limits screen's facts equal the vault's own views. The hash computed here
// from the fields read equals `mandateHash()`; every applied version is in the history with the hash its event
// carried; the presets are mandates the vault's validation accepts, with the average window the pools can serve.
import { erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { invalid, mandateHash } from "../../src/lib/controls/mandate";
import { readLimitsFacts } from "../../src/server/limits";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

describe("the Limits facts on HSK Chain testnet", () => {
  it("match the vault's own views", async () => {
    const f = await readLimitsFacts(client, config.vault);
    // the hash: computed here from what was read, and the vault's own
    expect(f.localHash).toBe(f.vaultHash);
    expect(mandateHash(f.mandate)).toBe(f.vaultHash);

    // every applied version, oldest to the current, each with the hash its event carried
    const applied = f.history.filter((r) => r.kind === "applied");
    expect(applied.map((r) => r.version).sort((a, b) => Number(a - b))).toEqual(
      Array.from({ length: Number(f.mandate.version) }, (_, i) => BigInt(i + 1)),
    );
    for (const r of applied) {
      if (r.kind !== "applied" || r.mandate === null) continue;
      expect(mandateHash(r.mandate), `version ${r.version}`).toBe(r.hash);
    }
    expect(f.appliedTx).toMatch(/^0x[0-9a-f]{64}$/);
    const v2 = applied.find((r) => r.version === 2n);
    expect(v2?.kind === "applied" ? v2.changes?.length : 0).toBeGreaterThan(0);

    // tokens: balances and books as the chain says
    for (const t of f.tokens) {
      const bal = await client.readContract({
        address: t.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [f.vault],
        blockNumber: f.block,
      });
      const book = await client.readContract({
        address: f.vault,
        abi: mandateVaultAbi,
        functionName: "bookBalance",
        args: [t.token],
        blockNumber: f.block,
      });
      expect(t.balance).toBe(bal);
      expect(t.booked).toBe(book);
    }
    expect(f.tokens[0]?.quote).toBe(true);

    // the pools keep 240 slots of history here, so 480 s is the longest average the vault would accept
    expect(f.maxTwapWindow).toBeLessThanOrEqual(1_800);
    expect(f.maxTwapWindow).toBeGreaterThanOrEqual(300);
    for (const p of f.presets) {
      expect(invalid({ ...p.mandate, version: f.mandate.version + 1n })).toBeNull();
      expect(p.mandate.twapWindow).toBeLessThanOrEqual(f.maxTwapWindow);
    }
  }, 180_000);
});
