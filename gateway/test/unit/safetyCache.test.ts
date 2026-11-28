// The safety verdicts the gateway keeps: a conclusive one served again while fresh and while the token's code (with
// its implementation's) is the code checked; an inconclusive one or a failure kept only briefly; a pool that does not
// trade against USDT refused before any fork starts; one check at a time across pools, shared by requests together.
import { describe, expect, it } from "vitest";
import { keccak256, type Address, type Hex } from "viem";
import type { ChainClient } from "../../src/chain/client.js";
import { MAINNET } from "../../src/config/networks.js";
import { RETRY_MS, SafetyCache, TTL_MS } from "../../src/sim/safetyCache.js";
import type { Safety } from "../../src/sim/tokenSafety.js";

const POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC" as Address;
const OTHER = "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16" as Address;
const ASSET = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1" as Address;
const USDT = MAINNET.tokens.USDT!.address;
const ZERO_SLOT = `0x${"0".repeat(64)}` as Hex;

function setup(opts: { code?: { now: Hex }; conclusive?: boolean; fail?: boolean; usdtPool?: boolean } = {}) {
  const code = opts.code ?? { now: "0x6001" as Hex };
  let clock = 1_000_000;
  let runs = 0;
  let inFlight = 0;
  let mostInFlight = 0;
  const client = {
    public: {
      getCode: async () => code.now,
      getStorageAt: async () => ZERO_SLOT,
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === "token0" ? ASSET : opts.usdtPool === false ? ASSET : USDT,
    },
  } as unknown as ChainClient;
  const check = async (): Promise<Safety> => {
    runs++;
    inFlight++;
    mostInFlight = Math.max(mostInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    if (opts.fail) throw new Error("anvil could not start");
    const conclusive = opts.conclusive ?? true;
    return { token: ASSET, tokenCodeHash: keccak256(code.now), safe: conclusive, conclusive } as unknown as Safety;
  };
  const cache = new SafetyCache(MAINNET, client, undefined, check, () => clock);
  return { cache, runs: () => runs, most: () => mostInFlight, advance: (ms: number) => (clock += ms) };
}

describe("SafetyCache", () => {
  it("serves a conclusive verdict again and checks again after the time to live", async () => {
    const t = setup();
    expect((await t.cache.get(POOL)).cached).toBe(false);
    expect((await t.cache.get(POOL)).cached).toBe(true);
    t.advance(TTL_MS);
    expect((await t.cache.get(POOL)).cached).toBe(false);
    expect(t.runs()).toBe(2);
  });

  it("checks again the moment the token's code changes", async () => {
    const code = { now: "0x6001" as Hex };
    const t = setup({ code });
    await t.cache.get(POOL);
    code.now = "0x6002";
    expect((await t.cache.get(POOL)).cached).toBe(false);
    expect(t.runs()).toBe(2);
  });

  it("keeps an inconclusive verdict only briefly", async () => {
    const t = setup({ conclusive: false });
    await t.cache.get(POOL);
    expect((await t.cache.get(POOL)).cached).toBe(true);
    t.advance(RETRY_MS);
    expect((await t.cache.get(POOL)).cached).toBe(false);
  });

  it("remembers a failed check for a while instead of starting a fork on every request", async () => {
    const t = setup({ fail: true });
    await expect(t.cache.get(POOL)).rejects.toThrow(/UPSTREAM_ERROR: the safety check failed/);
    await expect(t.cache.get(POOL)).rejects.toThrow(/the last check failed/);
    expect(t.runs()).toBe(1);
    t.advance(RETRY_MS);
    await expect(t.cache.get(POOL)).rejects.toThrow(/failed/);
    expect(t.runs()).toBe(2);
  });

  it("refuses a pool that does not trade against USDT before any check starts", async () => {
    const t = setup({ usdtPool: false });
    await expect(t.cache.get(POOL)).rejects.toThrow(/INVALID_PARAMS: .* does not trade against USDT/);
    expect(t.runs()).toBe(0);
  });

  it("runs one check at a time across pools, and one per pool for requests together", async () => {
    const t = setup();
    await Promise.all([t.cache.get(POOL), t.cache.get(POOL), t.cache.get(OTHER), t.cache.get(OTHER)]);
    expect(t.runs()).toBe(2);
    expect(t.most()).toBe(1);
  });
});
