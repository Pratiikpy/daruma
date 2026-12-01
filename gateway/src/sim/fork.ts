// A local Anvil fork of HSK Chain at a block, for simulations nothing on the real chain sees. Adapted from Aletheia's
// `sim/anvil.ts` (Prateek's own, MIT): the same start-and-poll, snapshot, revert and fresh-wallet steps, with its
// weaknesses fixed. Anvil is spawned without a shell, so stopping it stops the process and not a shell around it. Every
// fork takes a free port the system assigns. An RPC error is raised, never returned as an empty result. A fresh wallet
// is a random address the fork impersonates, so no private key exists anywhere. Reads from the public node are paced
// and retried, because the node bans a client that asks too fast (Cloudflare error 1015, seen 2026-11-28).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";

const START_TIMEOUT_MS = 60_000;
const START_ATTEMPTS = 4;
const CALL_TIMEOUT_MS = 180_000;
// the public nodes refuse a client that asks too fast (HTTP 429, Cloudflare 1015): each fork reads slowly and waits
// out a refusal, and a fork whose first read was refused is started again rather than failing the check
const PACING = ["--compute-units-per-second", "100", "--retries", "12", "--fork-retry-backoff", "5000"];

export class ForkError extends Error {}

/**
 * The anvil to start (`DARUMA_ANVIL`, else `anvil` on the path), refused when older than 1.10.1: an older anvil can
 * deadlock in fork mode when fork reads and `eth_getLogs` run together (foundry-rs/foundry#17596), which this gateway
 * does. The same check as the core's paper launcher and fork tests.
 */
export function anvilBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const exe = env.DARUMA_ANVIL ?? "anvil";
  const out = spawnSync(exe, ["--version"], { encoding: "utf8", windowsHide: true });
  const m = /Version: (\d+)\.(\d+)\.(\d+)/.exec(out.stdout ?? "");
  const [a, b, c] = m === null ? [0, 0, 0] : [Number(m[1]), Number(m[2]), Number(m[3])];
  if (a < 1 || (a === 1 && (b < 10 || (b === 10 && c < 1))))
    throw new ForkError(
      `anvil ${a}.${b}.${c} at ${exe} can deadlock in fork mode: set DARUMA_ANVIL to 1.10.1 or later`,
    );
  return exe;
}

/** Where an ERC-20's `balanceOf` mapping may live: a plain slot (Solidity's layout, or Vyper's argument order), or
 *  OpenZeppelin 5's namespaced `ERC20Storage`, whose first field is the balances mapping (ERC-7201). */
const OZ5_ERC20_STORAGE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const MAX_PLAIN_SLOT = 50n;
const balanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** Every fork this process started and has not stopped: stopped when the process ends, so none outlives the gateway. */
const LIVE = new Set<AnvilFork>();
process.once("exit", () => {
  for (const f of LIVE) f.stop();
});

/** A port nothing is listening on, as the system assigns it. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      s.close(() => (port > 0 ? resolve(port) : reject(new ForkError("no free port"))));
    });
  });
}

export class AnvilFork {
  private proc: ChildProcess | null = null;
  rpcUrl = "";
  pub!: PublicClient;
  /** The block the fork copies: the evidence a result is replayed from. */
  forkBlock = 0n;
  forkBlockHash: Hex = "0x";

  constructor(
    private readonly upstream: string,
    private readonly chainId: number,
    private readonly at?: bigint,
  ) {}

  async start(): Promise<void> {
    let last: unknown;
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
      try {
        await this.startOnce();
        return;
      } catch (e) {
        last = e;
        this.stop();
        if (!(e instanceof ForkError)) throw e;
        await new Promise((r) => setTimeout(r, 10_000 * attempt));
      }
    }
    throw last instanceof Error ? last : new ForkError(String(last));
  }

  private async startOnce(): Promise<void> {
    const port = await freePort();
    this.rpcUrl = `http://127.0.0.1:${port}`;
    const args = ["--fork-url", this.upstream, "--port", String(port), "--chain-id", String(this.chainId), "--silent"];
    if (this.at !== undefined) args.push("--fork-block-number", String(this.at));
    this.proc = spawn(anvilBinary(), [...args, ...PACING], { stdio: "ignore", windowsHide: true });
    LIVE.add(this);
    const failed = new Promise<never>((_, reject) => {
      this.proc?.once("error", (e) => reject(new ForkError(`anvil could not start: ${e.message}`)));
      this.proc?.once("exit", (code) => reject(new ForkError(`anvil could not start: it exited with ${code}`)));
    });
    this.pub = createPublicClient({ transport: http(this.rpcUrl, { retryCount: 0 }) });
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const info = (await Promise.race([this.call("anvil_nodeInfo", []), failed])) as {
          forkConfig?: { forkBlockNumber?: number };
        };
        const n = info.forkConfig?.forkBlockNumber;
        if (n === undefined) throw new ForkError("anvil is not forking");
        this.forkBlock = BigInt(n);
        const block = await this.pub.getBlock({ blockNumber: this.forkBlock });
        this.forkBlockHash = block.hash;
        return;
      } catch (e) {
        if (e instanceof ForkError && e.message.startsWith("anvil could not start")) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    this.stop();
    throw new ForkError(`anvil did not answer within ${START_TIMEOUT_MS / 1000} s`);
  }

  /** A JSON-RPC call to the fork; an error from the node is raised. */
  async call(method: string, params: unknown[]): Promise<unknown> {
    const res = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new ForkError(`${method}: ${body.error.message}`);
    return body.result;
  }

  /** A random address the fork lets anyone act as, funded with native gas: a new origin for each test. */
  async freshAccount(nativeWei: bigint): Promise<Address> {
    const address = getAddress(`0x${randomBytes(20).toString("hex")}`);
    await this.call("anvil_setBalance", [address, `0x${nativeWei.toString(16)}`]);
    await this.call("anvil_impersonateAccount", [address]);
    return address;
  }

  /**
   * Give `holder` exactly `amount` of `token` by writing its balance where the token keeps it, found by trying each
   * candidate slot and reading `balanceOf` back (a wrong slot is put back as it was). The fork alone changes: this
   * funds a test without depending on someone on the real chain holding enough. False when no candidate fits.
   */
  async deal(token: Address, holder: Address, amount: bigint): Promise<boolean> {
    const keys: Hex[] = [
      keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, OZ5_ERC20_STORAGE])),
    ];
    for (let slot = 0n; slot <= MAX_PLAIN_SLOT; slot++) {
      keys.push(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, slot])));
      keys.push(keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [slot, holder])));
    }
    const value = toHex(amount, { size: 32 });
    for (const key of keys) {
      const before = (await this.call("eth_getStorageAt", [token, key, "latest"])) as Hex;
      await this.call("anvil_setStorageAt", [token, key, value]);
      const got = await this.pub
        .readContract({ address: token, abi: balanceAbi, functionName: "balanceOf", args: [holder] })
        .catch(() => -1n);
      if (got === amount) return true;
      await this.call("anvil_setStorageAt", [token, key, toHex(BigInt(before), { size: 32 })]);
    }
    return false;
  }

  async impersonate(address: Address): Promise<void> {
    await this.call("anvil_impersonateAccount", [address]);
    await this.call("anvil_setBalance", [address, "0x56bc75e2d63100000"]);
  }

  /**
   * A transaction from an impersonated account: `ok`, or the revert the chain gave. Only a revert is an answer about
   * the contract; anything else (the node unreachable, a timeout, a rate limit) is raised as a `ForkError`, so a
   * failure of the test itself is never read as a defect of what it tests.
   */
  async send(from: Address, to: Address, data: Hex): Promise<{ ok: boolean; reason: string }> {
    let hash: Hex;
    try {
      hash = (await this.call("eth_sendTransaction", [{ from, to, data, gas: "0x7a1200" }])) as Hex;
    } catch (e) {
      const why = firstLine(e);
      if (/revert/i.test(why)) return { ok: false, reason: why };
      throw new ForkError(`the fork did not take the transaction: ${why}`);
    }
    const receipt = await this.pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
    return { ok: receipt.status === "success", reason: receipt.status === "success" ? "" : "reverted" };
  }

  /** Move the fork's clock on and mine `blocks` blocks at two-second spacing. */
  async wait(seconds: number, blocks: number): Promise<void> {
    await this.call("evm_increaseTime", [seconds]);
    await this.call("anvil_mine", [`0x${blocks.toString(16)}`]);
  }

  async snapshot(): Promise<string> {
    return (await this.call("evm_snapshot", [])) as string;
  }

  async revert(id: string): Promise<void> {
    const ok = (await this.call("evm_revert", [id])) as boolean;
    if (!ok) throw new ForkError(`the fork could not return to snapshot ${id}`);
  }

  stop(): void {
    if (this.proc !== null && this.proc.exitCode === null) this.proc.kill();
    this.proc = null;
    LIVE.delete(this);
  }
}

/** An error's first line: viem's messages carry a long trace after it. */
export function firstLine(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.split("\n", 1)[0] ?? text;
}
