// The token safety verdicts the gateway serves. A check forks the chain and trades on it, so it takes a minute or two:
// a conclusive verdict for a pool is kept and served again while it is younger than `TTL_MS` and the token's code
// (with its implementation's, for a proxy) is the code that was checked. An inconclusive verdict, or a check that
// failed, is kept for `RETRY_MS` only, so a broken check is neither trusted nor run again on every request.
//
// Each check starts a local fork that reads the public node hard, and the node bans a client that asks too fast. So one
// check runs at a time across every pool, a check has a deadline, and requests for a pool already being checked share
// that one check.
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { v3PoolAbi } from "../chain/abis.js";
import type { ChainClient } from "../chain/client.js";
import type { NetworkConfig } from "../config/networks.js";
import { checkToken, type CheckOptions, type Safety } from "./tokenSafety.js";

export const TTL_MS = 6 * 60 * 60 * 1000;
export const RETRY_MS = 10 * 60 * 1000;
export const DEADLINE_MS = 10 * 60 * 1000;
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export type Checker = (net: NetworkConfig, upstream: string, pool: Address, options: CheckOptions) => Promise<Safety>;

type Held = { safety: Safety; at: number } | { error: string; at: number };

export class SafetyCache {
  private readonly held = new Map<Address, Held>();
  private readonly running = new Map<Address, Promise<Safety>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly net: NetworkConfig,
    private readonly client: ChainClient,
    private readonly vault: Address | undefined,
    private readonly check: Checker = checkToken,
    private readonly now: () => number = Date.now,
  ) {}

  /** The code hash a verdict was made on, read now: the token's, with its EIP-1967 implementation's if it has one. */
  private async codeHash(token: Address): Promise<Hex> {
    const code = (await this.client.public.getCode({ address: token })) ?? "0x";
    const slot = await this.client.public.getStorageAt({ address: token, slot: IMPLEMENTATION_SLOT });
    if (slot === undefined || BigInt(slot) === 0n) return keccak256(code);
    const impl = (await this.client.public.getCode({ address: getAddress(`0x${slot.slice(-40)}`) })) ?? "0x";
    return keccak256(`0x${code.slice(2)}${impl.slice(2)}`);
  }

  /** Only a pool that trades against USDT is checked: the check buys with USDT, and anything else is refused here. */
  private async tradesAgainstUsdt(pool: Address): Promise<boolean> {
    const usdt = this.net.tokens.USDT?.address;
    const p = { address: pool, abi: v3PoolAbi } as const;
    const [t0, t1] = await Promise.all([
      this.client.public.readContract({ ...p, functionName: "token0" }),
      this.client.public.readContract({ ...p, functionName: "token1" }),
    ]);
    return usdt !== undefined && (t0 === usdt || t1 === usdt);
  }

  async get(pool: Address): Promise<{ safety: Safety; cached: boolean }> {
    const held = this.held.get(pool);
    if (held !== undefined) {
      const age = this.now() - held.at;
      if ("error" in held && age < RETRY_MS) throw new Error(`UPSTREAM_ERROR: the last check failed: ${held.error}`);
      if ("safety" in held && age < (held.safety.conclusive ? TTL_MS : RETRY_MS)) {
        if ((await this.codeHash(held.safety.token)) === held.safety.tokenCodeHash) {
          return { safety: held.safety, cached: true };
        }
      }
    }
    if (!(await this.tradesAgainstUsdt(pool))) throw new Error(`INVALID_PARAMS: ${pool} does not trade against USDT`);
    let run = this.running.get(pool);
    if (run === undefined) {
      run = this.queued(pool).finally(() => this.running.delete(pool));
      this.running.set(pool, run);
    }
    try {
      const safety = await run;
      this.held.set(pool, { safety, at: this.now() });
      return { safety, cached: false };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.held.set(pool, { error, at: this.now() });
      throw new Error(`UPSTREAM_ERROR: the safety check failed: ${error}`);
    }
  }

  /** One check at a time, each with a deadline. */
  private queued(pool: Address): Promise<Safety> {
    const next = this.queue.then(() =>
      Promise.race([
        this.check(this.net, this.net.rpcUrl, pool, this.vault === undefined ? {} : { vault: this.vault }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`the check did not finish within ${DEADLINE_MS / 60_000} minutes`)),
            DEADLINE_MS,
          ).unref(),
        ),
      ]),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }
}
