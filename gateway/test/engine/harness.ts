// A local HSK Chain for the engine's tests: Anvil forking mainnet at a fixed block, Daruma's contracts deployed by the
// real deploy script, the vault funded, the WHSK/USDT pool listed, the agent set and the world reference written.
// RPC faults are injected by a fetch that sits between the engine and Anvil.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { decisionBookAbi, mandateVaultAbi } from "@daruma/abi";
import { chainOf, createChainClient, type ChainClient } from "../../src/chain/client.js";
import { MAINNET, type NetworkConfig } from "../../src/config/networks.js";
import type { Wiring } from "../../src/engine/calls.js";

// Anvil's well-known development keys (no value anywhere): owner, guardian, agent, keeper, a stranger
export const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  guardian: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  agent: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  keeper: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  stranger: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f9733639f19c30a34926a",
} as const satisfies Record<string, Hex>;

export const ACCOUNTS = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, privateKeyToAccount(v)])) as Record<
  keyof typeof KEYS,
  ReturnType<typeof privateKeyToAccount>
>;

const FORK_BLOCK = 30_751_000n;
const POOL = getAddress("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
const USDT = getAddress("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029");
const WHSK = getAddress("0xB210D2120d57b758EE163cFfb43e73728c471Cf1");
const contractsDir = resolve(import.meta.dirname, "../../../contracts");

export interface Rule {
  readonly method: string;
  /** what to do: answer an error without forwarding; forward then answer an error; forward and answer null */
  readonly action: "fail-before" | "fail-after" | "null-result" | "status-429" | "hook";
  /** for "hook": run before the call is forwarded (a test acts while the engine waits on the chain) */
  readonly hook?: () => Promise<void> | void;
  /** how many matching calls to affect; Infinity for all */
  times: number;
}

/**
 * The node the fork tests run on (`DARUMA_ANVIL`, else `anvil` on the path), refused when older than 1.10.1: an older
 * anvil can deadlock in fork mode when fork reads and `eth_getLogs` run together (foundry-rs/foundry#17596), which the
 * gateway's pool scan does. The same check as the core's paper launcher.
 */
export function anvilBinary(): string {
  const exe = process.env.DARUMA_ANVIL ?? "anvil";
  const out = spawnSync(exe, ["--version"], { encoding: "utf8" });
  const m = /Version: (\d+)\.(\d+)\.(\d+)/.exec(out.stdout ?? "");
  const v = m === null ? [0, 0, 0] : [Number(m[1]), Number(m[2]), Number(m[3])];
  const [a = 0, b = 0, c = 0] = v;
  if (a < 1 || (a === 1 && (b < 10 || (b === 10 && c < 1))))
    throw new Error(`anvil ${v.join(".")} at ${exe} can deadlock in fork mode: set DARUMA_ANVIL to 1.10.1 or later`);
  return exe;
}

export class Chain {
  readonly rules: Rule[] = [];
  private constructor(
    readonly proc: ChildProcess,
    readonly url: string,
    readonly net: NetworkConfig,
    readonly vault: Address,
    readonly book: Address,
    readonly feed: Address,
  ) {}

  static async start(port: number): Promise<Chain> {
    const proc = spawn(
      anvilBinary(),
      [
        "--fork-url",
        MAINNET.rpcUrl,
        "--fork-block-number",
        FORK_BLOCK.toString(),
        "--port",
        String(port),
        "--chain-id",
        "177",
        "--silent",
        // the public node bans an address that asks too fast (Cloudflare error 1015, seen 2026-11-28): pace the
        // fork's reads and back off on a refusal
        "--compute-units-per-second",
        "150",
        "--retries",
        "8",
        "--fork-retry-backoff",
        "2000",
      ],
      {
        stdio: "ignore",
      },
    );
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        });
        if (r.ok) break;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // on a fork the development accounts start with the forked chain's balances: give each of them gas money
    for (const acc of Object.values(ACCOUNTS)) {
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "anvil_setBalance",
          params: [acc.address, "0x3635C9ADC5DEA00000"],
        }),
      });
    }
    const deployed = spawnSync(
      "forge",
      ["script", "script/Deploy.s.sol", "--rpc-url", url, "--broadcast", "--private-key", KEYS.owner],
      {
        cwd: contractsDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GUARDIAN: ACCOUNTS.guardian.address,
          KEEPER: ACCOUNTS.keeper.address,
          LOOSEN_DELAY: "3600",
        },
        timeout: 600_000,
      },
    );
    const out = `${deployed.stdout}\n${deployed.stderr}`;
    const grab = (name: string): Address => {
      const m = new RegExp(`^\\s*${name} (0x[0-9a-fA-F]{40})`, "m").exec(out);
      if (!m?.[1]) throw new Error(`deploy did not report ${name}:\n${out.slice(-2000)}`);
      return getAddress(m[1]);
    };
    const net: NetworkConfig = { ...MAINNET, rpcUrl: url, wsUrl: null };
    const chain = new Chain(proc, url, net, grab("vault"), grab("book"), grab("feed"));
    await chain.setUp();
    return chain;
  }

  stop(): void {
    this.proc.kill();
  }

  /** A JSON-RPC call straight to Anvil. */
  async rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const r = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await r.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  }

  async mine(blocks = 1): Promise<void> {
    await this.rpc("anvil_mine", [`0x${blocks.toString(16)}`]);
  }

  async automine(on: boolean): Promise<void> {
    await this.rpc("evm_setAutomine", [on]);
  }

  async warp(seconds: number): Promise<void> {
    await this.rpc("evm_increaseTime", [seconds]);
    await this.mine(1);
  }

  /** A chain client whose requests pass through the fault rules. */
  client(): ChainClient {
    const rules = this.rules;
    const url = this.url;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      let method = "";
      try {
        const parsed = JSON.parse(body) as { method?: string } | { method?: string }[];
        method = Array.isArray(parsed) ? (parsed[0]?.method ?? "") : (parsed.method ?? "");
      } catch {
        // not JSON
      }
      const rule = rules.find((r) => r.method === method && r.times > 0);
      if (rule === undefined) return fetch(input, init);
      rule.times -= 1;
      if (rule.action === "hook") {
        await rule.hook?.();
        return fetch(input, init);
      }
      if (rule.action === "status-429") return new Response("busy", { status: 429 });
      if (rule.action === "fail-before") throw new Error(`injected: ${method} failed before reaching the node`);
      const res = await fetch(input, init);
      if (rule.action === "fail-after") {
        await res.text();
        throw new Error(`injected: ${method} reached the node but the answer was lost`);
      }
      const original = (await res.json()) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: original.id, result: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    void url;
    return createChainClient(this.net, {
      fetchImpl,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, timeoutMs: 30_000 },
    });
  }

  wiring(): Wiring {
    return { chainId: 177, agent: ACCOUNTS.agent.address, vault: this.vault, book: this.book };
  }

  private wallet(key: keyof typeof KEYS) {
    return createWalletClient({ account: ACCOUNTS[key], chain: chainOf(this.net), transport: http(this.url) });
  }

  async send(key: keyof typeof KEYS, to: Address, data: Hex): Promise<Hex> {
    const hash = await this.wallet(key).sendTransaction({ to, data, value: 0n });
    await this.rpc("eth_getTransactionReceipt", [hash]);
    return hash;
  }

  /** Fund the vault with 200 USDT, list the pool, set the agent, write the world price. */
  private async setUp(): Promise<void> {
    const erc20 = parseAbi([
      "function transfer(address,uint256) returns (bool)",
      "function approve(address,uint256) returns (bool)",
    ]);
    // the pool holds the chain's USDT: on the fork it hands some to the owner
    await this.rpc("anvil_impersonateAccount", [POOL]);
    await this.rpc("anvil_setBalance", [POOL, "0x56BC75E2D63100000"]);
    await this.rpc("eth_sendTransaction", [
      {
        from: POOL,
        to: USDT,
        data: encodeFunctionData({
          abi: erc20,
          functionName: "transfer",
          args: [ACCOUNTS.owner.address, 1_000_000_000n],
        }),
      },
    ]);
    await this.rpc("anvil_stopImpersonatingAccount", [POOL]);
    await this.send(
      "owner",
      USDT,
      encodeFunctionData({ abi: erc20, functionName: "approve", args: [this.vault, 200_000_000n] }),
    );
    await this.send(
      "owner",
      this.vault,
      encodeFunctionData({ abi: mandateVaultAbi, functionName: "deposit", args: [USDT, 200_000_000n] }),
    );
    const now = BigInt((await this.rpc<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false])).timestamp);
    await this.send(
      "owner",
      this.vault,
      encodeFunctionData({
        abi: mandateVaultAbi,
        functionName: "queueAgent",
        args: [ACCOUNTS.agent.address, now + 30n * 86_400n, 1_000_000_000n],
      }),
    );
    await this.warp(3601);
    await this.send("stranger", this.vault, encodeFunctionData({ abi: mandateVaultAbi, functionName: "applyPool" }));
    await this.send("stranger", this.vault, encodeFunctionData({ abi: mandateVaultAbi, functionName: "applyAgent" }));
    await this.refreshReference();
  }

  /** The keeper writes the pool's spot price as the world price. */
  async refreshReference(): Promise<void> {
    const slot0 = await this.client().public.readContract({
      address: POOL,
      abi: parseAbi(["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"]),
      functionName: "slot0",
    });
    await this.send(
      "keeper",
      this.feed,
      encodeFunctionData({
        abi: parseAbi(["function update(address pool, int24 tick)"]),
        functionName: "update",
        args: [POOL, slot0[1]],
      }),
    );
  }

  /** A decision for a buy of `amountIn` USDT: the note, salt, text, and the trade it commits to. */
  async decision(
    amountIn: bigint,
    salt: Hex,
  ): Promise<{
    commitHash: Hex;
    executionHash: Hex;
    note: { pool: Address; above: boolean; levelTick: number; probBps: number; horizon: number; trade: boolean };
    text: string;
    trade: { pool: Address; buy: boolean; amountIn: bigint; minOut: bigint; deadline: bigint; decisionId: bigint };
  }> {
    const c = this.client().public;
    const [cumulatives] = await c.readContract({
      address: POOL,
      abi: parseAbi(["function observe(uint32[]) view returns (int56[], uint160[])"]),
      functionName: "observe",
      args: [[300, 0]],
    });
    const delta = (cumulatives[1] ?? 0n) - (cumulatives[0] ?? 0n);
    let mean = delta / 300n;
    if (delta < 0n && delta % 300n !== 0n) mean -= 1n;
    // WHSK is token0: a buy is a claim that the tick ends above, ten ticks past the price
    const note = { pool: POOL, above: true, levelTick: Number(mean) + 10, probBps: 6000, horizon: 3600, trade: true };
    const text = "the engine test decision";
    const head = await c.getBlock();
    const nextId = BigInt(
      (await c.readContract({ address: this.book, abi: decisionBookAbi, functionName: "count" })) as bigint,
    );
    const trade = { pool: POOL, buy: true, amountIn, minOut: 1n, deadline: head.timestamp + 110n, decisionId: nextId };
    const executionHash = (await c.readContract({
      address: this.vault,
      abi: mandateVaultAbi,
      functionName: "executionHashOf",
      args: [trade],
    })) as Hex;
    const commitHash = (await c.readContract({
      address: this.book,
      abi: decisionBookAbi,
      functionName: "commitmentOf",
      args: [note, salt, text],
    })) as Hex;
    return { commitHash, executionHash, note, text, trade };
  }
}

export function tempJournalPath(): string {
  return join(mkdtempSync(join(tmpdir(), "daruma-engine-")), "journal.sqlite");
}

/** An approval id for a test, as the risk kernel would mint one. */
export function approvalId(label: string): Hex {
  return keccak256(encodeAbiParameters([{ type: "string" }], [label]));
}

export { POOL, USDT, WHSK };
