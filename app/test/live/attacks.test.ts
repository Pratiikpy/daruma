// Z3 against HSK Chain testnet: every scenario, run as the browser runs it (one paced batch of `eth_call`s with state
// and block overrides against the vault's latest state), meets exactly the rule it tests, and the control trade passes.
import { describe, expect, it } from "vitest";
import { encodeFunctionData, toHex, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { executionHash, readTarget, runScenarios, SCENARIOS } from "../../src/lib/attacks";
import { configFromEnv } from "../../src/server/live";
import { PacedRpc } from "../../src/lib/verify/rpc";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });

describe("try to break it, on the testnet vault", () => {
  it("refuses every attack with its own rule, and lets the control trade through", async () => {
    const rpc = new PacedRpc(config.rpcUrl, "post", () => undefined);
    const t = await readTarget(rpc, 133, config.vault);
    const outcomes = await runScenarios(rpc, t, SCENARIOS);
    const table = outcomes.map(
      (o) =>
        `${o.id}: ${o.passed ? "passed" : (o.error ?? "?")} ${o.asExpected ? "" : "  <- NOT AS EXPECTED"} ${o.said?.en ?? ""}`,
    );
    console.log([`block ${t.head}, pool ${t.pool}, unlisted ${t.unlisted}`, ...table].join("\n"));
    expect(outcomes.filter((o) => !o.asExpected).map((o) => o.id)).toEqual([]);
    // the execution hash the browser computes is the vault's own
    const trade = {
      pool: t.pool,
      buy: true,
      amountIn: 10n ** 18n,
      minOut: 0n,
      deadline: t.headTime + 60n,
      decisionId: 0n,
    };
    const [theirs] = (await rpc.all([
      {
        method: "eth_call",
        params: [
          {
            to: t.vault,
            data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "executionHashOf", args: [trade] }),
          },
          toHex(t.head),
        ],
      },
    ])) as [Hex];
    expect(executionHash(t, trade)).toBe(theirs);
  }, 180_000);
});
