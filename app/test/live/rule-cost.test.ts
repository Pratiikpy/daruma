// X6 (PRD T9) against HSK Chain testnet: the owner's first rule on vault v2 (4 USDT of WHSK in two fills, 2026-12-01),
// its cost read by the app from the chain, equal to the unit to what the core's command computed from the record and
// the chain (`python -m daruma_core.rules.cost`, 2026-12-02). Past blocks never change, so neither may these figures.
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { clientFor, configFromEnv } from "../../src/server/live";
import { readRuleCost } from "../../src/server/ruleCost";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);
const RULE = "0xc94bdd7216939cdd573a8cf9c4cb3b39fe3afc1ab6d2bc4f8162a4c7f843bc0d";
const POOL = getAddress("0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab");

describe("a rule's cost on the testnet vault", () => {
  it("is the core's, figure for figure", { timeout: 180_000 }, async () => {
    const c = await readRuleCost(client, 133, config.vault, { ruleId: RULE, pool: POOL, buy: true });
    expect(c).not.toBeNull();
    if (c === null) return;
    expect(c.fills.map((f) => [f.block, f.tx, f.amountIn, f.amountOut, f.refTick, f.gasQuote])).toEqual([
      [
        36478367,
        "0xa90c49dba9e12d13c0ee3071a8af7e6fc02f76f907935e9cab5b615238c77001",
        2000000000000000000n,
        29682470159888685n,
        -42101,
        41971346881093484n,
      ],
      [
        36481682,
        "0xcd6ccc0d66022b7d9e8af4ec6d91e9fb84934087168eee36c5ce18bb8a12a1cf",
        2000000000000000000n,
        29682478456098440n,
        -42102,
        28855171300207122n,
      ],
    ]);
    expect(c.oneSwap.block).toBe(36478366);
    expect(c.oneSwap.amountOut).toBe(59361622114803920n);
    expect([c.spent, c.received, c.gasQuote, c.vsReference, c.vsOneSwap]).toEqual([
      4000000000000000000n,
      59364948615987125n,
      70826518181300606n,
      72450871299546520n,
      -35189222236691680n,
    ]);
    expect([c.vsReferenceBps, c.vsOneSwapBps]).toEqual(["181.13", "-87.97"]);
  });
});
