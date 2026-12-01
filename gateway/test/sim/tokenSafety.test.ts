// The token safety check (PRD P11) on forks of HSK Chain. The tokens the vault lists pass on mainnet, and WHSK on
// testnet, every leg within the quote, one vector trading as a contract the way the vault does. Five hostile tokens,
// each given a funded HSKSwap pool on a fork, are refused, each for its own reason: a transfer tax, a sell block,
// contracts barred from holding it, a tax that starts after half an hour, and an owner who may set a tax.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { MAINNET, TESTNET } from "../../src/config/networks.js";
import { AnvilFork } from "../../src/sim/fork.js";
import { checkToken, STANDARD_BRIDGE, TOLERANCE_BPS } from "../../src/sim/tokenSafety.js";

const FORK_BLOCK = 30_751_000n;
const TESTNET_BLOCK = 36_342_000n;
const WHSK_POOL = getAddress("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
const POSITIONS = getAddress("0xDF0A9b833Db0E4CeEa103A4408f3B68e7FC0cad5");
/** A contract that exists on both networks, standing in for the vault: a holder with code. */
const CONTRACT_HOLDER = getAddress("0xcA11bde05977b3631167028862bE2a173976CA11");
const USDT = MAINNET.tokens.USDT!.address;
const out = (name: string): { bytecode: { object: Hex } } =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../contracts/out/HostileTokens.sol/${name}.json`, import.meta.url)),
      "utf8",
    ),
  ) as { bytecode: { object: Hex } };
const factoryAbi = parseAbi([
  "function createPool(address a, address b, uint24 fee) returns (address pool)",
  "function getPool(address, address, uint24) view returns (address)",
]);
const poolAbi = parseAbi(["function initialize(uint160 sqrtPriceX96)"]);
const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function setPool(address pool)",
]);
const positionsAbi = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
const Q96 = 2n ** 96n;

describe("listed tokens", () => {
  it.each([
    ["WHSK", "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", "none"],
    ["WETH", "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16", "standard-bridge"],
    ["WBTC", "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A", "standard-bridge"],
  ])(
    "%s passes on mainnet, every leg within the quote",
    async (_name, pool, controls) => {
      const s = await checkToken(MAINNET, MAINNET.rpcUrl, getAddress(pool), { at: FORK_BLOCK, vault: CONTRACT_HOLDER });
      expect(s.safe, s.reasons.join("; ")).toBe(true);
      expect(s.conclusive).toBe(true);
      expect(s.vectors).toHaveLength(5);
      expect(s.vectors.some((v) => v.holder === CONTRACT_HOLDER)).toBe(true);
      for (const v of s.vectors) {
        expect(v.outcome).toBe("ok");
        expect(Math.max(v.buyDevBps ?? 99, v.transferDevBps ?? 99, v.sellDevBps ?? 99)).toBeLessThanOrEqual(
          TOLERANCE_BPS,
        );
        expect(BigInt(v.received)).toBeGreaterThan(0n);
      }
      expect(s.controls.verdict).toBe(controls);
      if (controls === "standard-bridge") expect(s.controls.bridge).toBe(STANDARD_BRIDGE);
      expect(s.forkBlock).toBe(FORK_BLOCK.toString());
    },
    1_500_000,
  );

  it("WHSK passes on testnet, where USDT is token0 with 18 decimals", async () => {
    const s = await checkToken(TESTNET, TESTNET.rpcUrl, TESTNET.pools[0]!.address, { at: TESTNET_BLOCK });
    expect(s.safe, s.reasons.join("; ")).toBe(true);
    expect(s.token).toBe(TESTNET.tokens.WHSK!.address);
  }, 1_500_000);

  it("WHSK passes on testnet at its head, though the listed pool holds less USDT than the largest vector spends", async () => {
    // seen on 2026-12-01: the pool held 79.7 USDT, so the 100 and 1,000 USDT vectors could not be funded from it and
    // the check never concluded; holders are now given their USDT in the token's storage on the fork
    const s = await checkToken(TESTNET, TESTNET.rpcUrl, TESTNET.pools[0]!.address);
    expect(s.conclusive, s.reasons.join("; ")).toBe(true);
    expect(s.safe, s.reasons.join("; ")).toBe(true);
    expect(s.vectors.every((v) => v.outcome === "ok")).toBe(true);
  }, 1_500_000);
});

describe("hostile tokens", () => {
  let fork: AnvilFork;
  let owner: Address;

  beforeAll(async () => {
    fork = new AnvilFork(MAINNET.rpcUrl, 177, FORK_BLOCK);
    await fork.start();
    owner = await fork.freshAccount(10n ** 21n);
    await fork.impersonate(WHSK_POOL);
    const funded = await fork.send(WHSK_POOL, USDT, encodeFunctionData({ abi: tokenAbi, functionName: "transfer",
      args: [owner, 200_000n * 10n ** 6n] })); // prettier-ignore
    expect(funded.ok).toBe(true);
  }, 300_000);

  afterAll(() => fork?.stop());

  /** Deploy `name`, give it a full-range HSKSwap pool against USDT at 1 USDT a token, and return the pool. */
  async function hostilePool(name: string): Promise<Address> {
    const hash = (await fork.call("eth_sendTransaction", [
      { from: owner, data: out(name).bytecode.object, gas: "0x2dc6c0" },
    ])) as Hex;
    const token = getAddress((await fork.pub.waitForTransactionReceipt({ hash })).contractAddress as Address);
    const send = async (to: Address, data: Hex) => expect((await fork.send(owner, to, data)).ok).toBe(true);
    await send(
      MAINNET.contracts.v3Factory,
      encodeFunctionData({ abi: factoryAbi, functionName: "createPool", args: [token, USDT, 3000] }),
    );
    const pool = await fork.pub.readContract({
      address: MAINNET.contracts.v3Factory,
      abi: factoryAbi,
      functionName: "getPool",
      args: [token, USDT, 3000],
    });
    const tokenIs0 = token.toLowerCase() < USDT.toLowerCase();
    // 1 token (18 decimals) = 1 USDT (6 decimals): raw token1 per raw token0 is 1e-12 or 1e12
    await send(
      pool,
      encodeFunctionData({
        abi: poolAbi,
        functionName: "initialize",
        args: [tokenIs0 ? Q96 / 1_000_000n : Q96 * 1_000_000n],
      }),
    );
    const tokens = 20_000n * 10n ** 18n;
    const usdt = 20_000n * 10n ** 6n;
    await send(token, encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [POSITIONS, tokens] }));
    await send(USDT, encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [POSITIONS, usdt] }));
    const [t0, t1, a0, a1] = tokenIs0 ? [token, USDT, tokens, usdt] : [USDT, token, usdt, tokens];
    await send(POSITIONS, encodeFunctionData({ abi: positionsAbi, functionName: "mint",
      args: [{ token0: t0, token1: t1, fee: 3000, tickLower: -887_220, tickUpper: 887_220, amount0Desired: a0,
        amount1Desired: a1, amount0Min: 0n, amount1Min: 0n, recipient: owner, deadline: 4_000_000_000n }] })); // prettier-ignore
    if (name === "SellBlockToken" || name === "ContractBlockToken") {
      await send(token, encodeFunctionData({ abi: tokenAbi, functionName: "setPool", args: [pool] }));
    }
    await fork.call("evm_mine", []);
    return getAddress(pool);
  }

  const refused = async (name: string) => {
    const pool = await hostilePool(name);
    const s = await checkToken(MAINNET, fork.rpcUrl, pool, { vault: CONTRACT_HOLDER });
    expect(s.safe).toBe(false);
    expect(s.conclusive, s.reasons.join("; ")).toBe(true);
    return s;
  };

  it("refuses a token that keeps 5% of every transfer, measuring the tax and never retrying a defect", async () => {
    const s = await refused("TaxToken");
    expect(s.vectors[0]!.buyDevBps).toBeGreaterThanOrEqual(490);
    expect(s.vectors.every((v) => v.attempts === 1)).toBe(true);
  }, 1_500_000);

  it("refuses a token that can be bought but not sold", async () => {
    const s = await refused("SellBlockToken");
    expect(s.reasons.join(" ")).toMatch(/cannot be sold/);
    expect(BigInt(s.vectors[0]!.received)).toBeGreaterThan(0n);
  }, 1_500_000);

  it("refuses a token that contracts may not hold: the quoter and the vault are contracts", async () => {
    const s = await refused("ContractBlockToken");
    const vault = s.vectors.find((v) => v.holder === CONTRACT_HOLDER)!;
    expect(vault.outcome).toBe("defect");
    // the quoter receives the token while it quotes a purchase, so no holder of any kind can get a quote
    expect(s.reasons.join(" ")).toMatch(/cannot be quoted|contracts may not hold it/);
    expect(s.vectors.every((v) => v.attempts === 1)).toBe(true);
  }, 1_500_000);

  it("refuses a token whose tax starts after half an hour, caught by the vector that holds it", async () => {
    const s = await refused("DelayedTaxToken");
    const held = s.vectors.find((v) => v.label.includes("held an hour"))!;
    expect(held.outcome).toBe("defect");
    expect(s.vectors[0]!.outcome).toBe("ok");
  }, 1_500_000);

  it("refuses a token that trades cleanly today but whose owner may set a tax", async () => {
    const s = await refused("OwnedTaxToken");
    expect(s.vectors.every((v) => v.outcome === "ok")).toBe(true);
    expect(s.controls.verdict).toBe("controlled");
    expect(s.controls.owner).toBe(owner);
    expect(s.reasons.join(" ")).toMatch(/an owner, .* may change it/);
  }, 1_500_000);
});
