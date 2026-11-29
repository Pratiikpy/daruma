// PRD P7 against HSK Chain testnet's own node (op-reth): the simulation the engine runs before every transaction works
// there, reports what a call would do, and its verdict follows from it. Nothing is sent.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { judgeSimulation, rpcSimulator } from "../../src/engine/preflight.js";

const RPC = "https://testnet.hsk.xyz";
const deployment = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../deployments/133.json", import.meta.url)), "utf8"),
) as { contracts: { vault: Address } };

async function request(method: string, params: unknown[]): Promise<unknown> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
  throw new Error("the testnet RPC kept answering 429");
}

describe("the pre-send simulation on HSK Chain testnet", () => {
  it("runs the agent's heartbeat on a copy of the chain: it succeeds and moves nothing out of the vault", async () => {
    const vault = deployment.contracts.vault;
    const block = BigInt((await request("eth_blockNumber", [])) as string);
    const agent = (await request("eth_call", [
      { to: vault, data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "agent" }) },
      `0x${block.toString(16)}`,
    ])) as string;
    const from = `0x${agent.slice(-40)}` as Address;
    const data = encodeFunctionData({ abi: mandateVaultAbi, functionName: "heartbeat" });
    const sim = await rpcSimulator(request).simulate({ from, to: vault, data }, block);
    expect(sim.status).toBe("0x1");
    const verdict = judgeSimulation(sim, vault, { kind: "none" });
    expect(verdict.ok).toBe(true);
    // the heartbeat emits its own event and nothing else
    expect(sim.logs).toHaveLength(1);
  }, 120_000);

  it("refuses the same call from a key that is not the agent, as the vault would", async () => {
    const vault = deployment.contracts.vault;
    const block = BigInt((await request("eth_blockNumber", [])) as string);
    const data = encodeFunctionData({ abi: mandateVaultAbi, functionName: "heartbeat" });
    const sim = await rpcSimulator(request).simulate(
      { from: "0x000000000000000000000000000000000000bad1", to: vault, data },
      block,
    );
    expect(sim.status).toBe("0x0");
    expect(judgeSimulation(sim, vault, { kind: "none" }).ok).toBe(false);
  }, 120_000);
});
