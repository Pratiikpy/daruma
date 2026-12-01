// The token safety check (PRD P11): before the vault trades an asset, it is bought, passed on and sold on a local
// fork of the chain, the way holders and the vault itself would, and refused if anything about it is not what a plain
// token does. Adapted from Aletheia's multi-vector buy-then-sell simulation (`sim/honeypot.ts`, Prateek's own, MIT):
// several sizes from fresh origins, each from a pristine snapshot, the fork block kept as evidence.
//
// Better than the source, after an independent review (2026-11-28):
// - Every leg is quoted on HSKSwap's QuoterV2 in the same fork state just before it runs, so the pool's fee and impact
//   are inside the quote and anything the token keeps or adds shows exactly, in either direction (Aletheia never
//   measured a V3 buy tax and estimated a sell tax from a coarse round trip).
// - One vector trades as the vault itself, a contract, so a token that treats contracts or that address differently is
//   caught on the address that will really trade it; one holds for an hour of blocks between buy and sell, so a tax or
//   block that starts later is caught; one trades at 1,000 USDT, so a tax above a size is caught.
// - A measured defect refuses at once. Only a failure of the test itself (the node, a timeout) is retried, and a test
//   that cannot finish is inconclusive, never a verdict either way.
// - What can change a token without changing its code is reported (an owner, a pause switch, a proxy and its
//   implementation, a bridge role), and certifies only when it is a pattern known to be safe (see `CONTROLS`).
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { erc20Abi, quoterV2Abi, v3FactoryAbi, v3PoolAbi } from "../chain/abis.js";
import type { NetworkConfig } from "../config/networks.js";
import { AnvilFork, firstLine, ForkError } from "./fork.js";

/** Anything a standard token keeps or adds beyond the quote: integer rounding only. */
export const TOLERANCE_BPS = 1;
const RETRIES = 2;
const GAS_WEI = 10n ** 20n;
const HOLD_S = 3_600;
/**
 * Blocks mined across the hold. The clock moves the full hour; mining an hour of blocks on a fork of the live chain
 * takes longer than the check may (measured 2026-11-29: every attempt timed out), so 30 are mined. A trap keyed to
 * elapsed time is caught; one keyed to more than 30 blocks is not, and is a stated limit of the check.
 */
const HOLD_BLOCKS = 30;
/** The OP Stack's L2StandardBridge predeploy: the only role bridged tokens on HSK Chain carry. */
export const STANDARD_BRIDGE = getAddress("0x4200000000000000000000000000000000000010");
const SLOT = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;
const token20 = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const controlsAbi = parseAbi([
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function bridge() view returns (address)",
  "function implementation() view returns (address)",
]);
const router02 = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

export interface Vector {
  readonly label: string;
  readonly holder: Address;
  readonly quoteIn: string;
  readonly quotedOut: string;
  readonly received: string;
  readonly buyDevBps: number | null;
  readonly transferDevBps: number | null;
  readonly quotedBack: string;
  readonly receivedBack: string;
  readonly sellDevBps: number | null;
  /** `ok`, a measured `defect`, or `inconclusive`: the test itself could not finish. */
  readonly outcome: "ok" | "defect" | "inconclusive";
  readonly reason: string;
  readonly attempts: number;
}

/** What can change the token's behaviour without changing its code. */
export interface Controls {
  readonly owner: Address | null;
  readonly paused: boolean | null;
  readonly bridge: Address | null;
  readonly implementation: Address | null;
  readonly implementationCodeHash: Hex | null;
  readonly verdict: "none" | "standard-bridge" | "controlled";
  readonly why: string;
}

export interface Safety {
  readonly chainId: number;
  readonly token: Address;
  readonly pool: Address;
  readonly quoteToken: Address;
  readonly forkBlock: string;
  readonly forkBlockHash: Hex;
  /** keccak256 of the token's code, and of its implementation's when it is a proxy: what `certify` compares. */
  readonly tokenCodeHash: Hex;
  readonly method: "fork-buy-transfer-hold-sell-v2";
  readonly toleranceBps: number;
  readonly vectors: readonly Vector[];
  readonly controls: Controls;
  /** Every vector finished: the verdict is an answer about the token, not about the test. */
  readonly conclusive: boolean;
  readonly safe: boolean;
  readonly reasons: readonly string[];
  readonly checkedAt: string;
}

const devBps = (expected: bigint, got: bigint): number => {
  if (expected === 0n) return got === 0n ? 0 : 10_000;
  const d = got > expected ? got - expected : expected - got;
  return Number((d * 10_000n) / expected);
};

async function quote(
  fork: AnvilFork,
  net: NetworkConfig,
  tokenIn: Address,
  tokenOut: Address,
  amount: bigint,
  fee: number,
): Promise<bigint> {
  // prettier-ignore
  const r = await fork.pub.simulateContract({
    address: net.contracts.quoterV2,
    abi: quoterV2Abi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn: amount, fee, sqrtPriceLimitX96: 0n }],
  });
  return r.result[0];
}

/** Whether a failed call is the contract's own revert, as opposed to the node or the test failing. */
function reverted(e: unknown): boolean {
  return e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError) !== null;
}

const balanceOf = (fork: AnvilFork, token: Address, who: Address): Promise<bigint> =>
  fork.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });

interface Case {
  readonly fork: AnvilFork;
  readonly net: NetworkConfig;
  readonly pool: Address;
  readonly token: Address;
  readonly quoteToken: Address;
  readonly fee: number;
}

interface Plan {
  readonly label: string;
  readonly quoteIn: bigint;
  /** A fixed holder (the vault), or a fresh address when absent. */
  readonly holder?: Address;
  readonly hold: boolean;
}

type Measured = Omit<Vector, "attempts">;

/** One holder: buy with `quoteIn`, pass a share on, wait if asked, sell the rest back. Throws on a test failure. */
async function vector(c: Case, plan: Plan): Promise<Measured> {
  const { fork, net, token, quoteToken, fee } = c;
  const router = net.contracts.swapRouter02;
  let holder: Address;
  if (plan.holder === undefined) holder = await fork.freshAccount(GAS_WEI);
  else {
    holder = plan.holder;
    await fork.impersonate(holder);
  }
  const friend = await fork.freshAccount(GAS_WEI);
  const sink = getAddress(`0x${keccak256(friend).slice(2, 42)}`);
  const base = { label: plan.label, holder, quoteIn: plan.quoteIn.toString(), quotedOut: "0", received: "0",
    buyDevBps: null, transferDevBps: null, quotedBack: "0", receivedBack: "0", sellDevBps: null }; // prettier-ignore
  const defect = (m: Partial<Measured>, reason: string): Measured => ({ ...base, ...m, outcome: "defect", reason });
  const call = (to: Address, data: Hex) => fork.send(holder, to, data);
  // the holder is given exactly what the test spends on top of what it holds, written into the quote token's storage on
  // the fork: a thin pool (testnet's held 79.7 USDT on 2026-12-01) cannot hand over 1,000; the pool funds it only when
  // the token keeps its balances where no candidate slot finds them
  const held = await balanceOf(fork, quoteToken, holder);
  if (!(await fork.deal(quoteToken, holder, held + plan.quoteIn))) {
    await fork.impersonate(c.pool);
    const funded = await fork.send(c.pool, quoteToken, encodeFunctionData({ abi: token20, functionName: "transfer",
      args: [holder, plan.quoteIn] })); // prettier-ignore
    if (!funded.ok) throw new ForkError(`the test could not be funded: ${funded.reason}`);
  }
  const before = await balanceOf(fork, token, holder);
  if (
    !(
      await call(
        quoteToken,
        encodeFunctionData({ abi: token20, functionName: "approve", args: [router, plan.quoteIn] }),
      )
    ).ok
  ) {
    throw new ForkError("USDT could not be approved for the test");
  }
  let quotedOut: bigint;
  try {
    quotedOut = await quote(fork, net, quoteToken, token, plan.quoteIn, fee);
  } catch (e) {
    // a quote that reverts is the token refusing the quoter (a contract) the transfer: the vault could not trade it
    if (!reverted(e)) throw e;
    return defect({}, `a purchase cannot be quoted: ${firstLine(e)}`);
  }
  const bought = await call(router, encodeFunctionData({ abi: router02, functionName: "exactInputSingle",
    args: [{ tokenIn: quoteToken, tokenOut: token, fee, recipient: holder, amountIn: plan.quoteIn,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] })); // prettier-ignore
  const q = { quotedOut: quotedOut.toString() };
  if (!bought.ok) return defect(q, `the token cannot be bought: ${bought.reason}`);
  const received = (await balanceOf(fork, token, holder)) - before;
  const afterBuy = { ...q, received: received.toString(), buyDevBps: devBps(quotedOut, received) };
  if (received <= 0n) return defect(afterBuy, "the buy delivered nothing (a trap)");
  const share = received / 10n;
  const sent = await call(token, encodeFunctionData({ abi: token20, functionName: "transfer", args: [friend, share] }));
  if (!sent.ok) return defect(afterBuy, `the token cannot be passed on: ${sent.reason}`);
  const arrived = await balanceOf(fork, token, friend);
  const afterTransfer = { ...afterBuy, transferDevBps: devBps(share, arrived) };
  if (plan.hold) await fork.wait(HOLD_S, HOLD_BLOCKS);
  const rest = (await balanceOf(fork, token, holder)) - before;
  if (rest <= 0n) return defect(afterTransfer, "the holder's balance vanished while it held the token");
  if (!(await call(token, encodeFunctionData({ abi: token20, functionName: "approve", args: [router, rest] }))).ok) {
    return defect(afterTransfer, "the token cannot be approved for a sale");
  }
  let quotedBack: bigint;
  try {
    quotedBack = await quote(fork, net, token, quoteToken, rest, fee);
  } catch (e) {
    if (!reverted(e)) throw e;
    return defect(afterTransfer, `a sale cannot be quoted: ${firstLine(e)}`);
  }
  const sold = await call(router, encodeFunctionData({ abi: router02, functionName: "exactInputSingle",
    args: [{ tokenIn: token, tokenOut: quoteToken, fee, recipient: sink, amountIn: rest, amountOutMinimum: 0n,
      sqrtPriceLimitX96: 0n }] })); // prettier-ignore
  const afterQuote = { ...afterTransfer, quotedBack: quotedBack.toString() };
  if (!sold.ok) return defect(afterQuote, `the token cannot be sold: ${sold.reason}`);
  const receivedBack = await balanceOf(fork, quoteToken, sink);
  const final = { ...afterQuote, receivedBack: receivedBack.toString(), sellDevBps: devBps(quotedBack, receivedBack) };
  const worst = Math.max(final.buyDevBps, final.transferDevBps, final.sellDevBps);
  if (worst > TOLERANCE_BPS) {
    return defect(
      final,
      `the token moves ${worst} bps away from the quote (buy ${final.buyDevBps}, transfer ${final.transferDevBps}, sell ${final.sellDevBps})`,
    );
  }
  return { ...base, ...final, outcome: "ok", reason: "" };
}

async function word(fork: AnvilFork, token: Address, slot: Hex, at?: bigint): Promise<Address | null> {
  const raw = await fork.pub.getStorageAt({ address: token, slot, blockNumber: at });
  if (raw === undefined || BigInt(raw) === 0n) return null;
  return getAddress(`0x${raw.slice(-40)}`);
}

async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null; // the token has no such function: the control is absent
  }
}

/** The token's controls, and the code hash `certify` compares: the token's, with its implementation's if a proxy. */
export async function readControls(
  fork: AnvilFork,
  token: Address,
  at?: bigint,
): Promise<{ controls: Controls; codeHash: Hex }> {
  const read = <T>(functionName: "owner" | "paused" | "bridge" | "implementation") =>
    optional(
      () => fork.pub.readContract({ address: token, abi: controlsAbi, functionName, blockNumber: at }) as Promise<T>,
    );
  const [owner, paused, bridge] = [
    await read<Address>("owner"),
    await read<boolean>("paused"),
    await read<Address>("bridge"),
  ];
  let implementation = await word(fork, token, SLOT.implementation, at);
  const beacon = await word(fork, token, SLOT.beacon, at);
  if (implementation === null && beacon !== null) {
    implementation = await optional(() => fork.pub.readContract({ address: beacon, abi: controlsAbi,
      functionName: "implementation", blockNumber: at })); // prettier-ignore
  }
  const code = (await fork.pub.getCode({ address: token, blockNumber: at })) ?? "0x";
  // EIP-1167: a minimal proxy's code names its target
  const minimal = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
  if (implementation === null && minimal?.[1] !== undefined) implementation = getAddress(`0x${minimal[1]}`);
  const implCode =
    implementation === null ? null : ((await fork.pub.getCode({ address: implementation, blockNumber: at })) ?? "0x");
  const implementationCodeHash = implCode === null ? null : keccak256(implCode);
  const codeHash = implCode === null ? keccak256(code) : keccak256(`0x${code.slice(2)}${implCode.slice(2)}`);
  const owned = owner !== null && BigInt(owner) !== 0n;
  let verdict: Controls["verdict"] = "none";
  const why: string[] = [];
  if (owned) why.push(`an owner, ${owner}, may change it`);
  if (paused !== null) why.push("it can be paused");
  if (implementation !== null) why.push(`it is a proxy for ${implementation}, which can be replaced`);
  if (bridge !== null && getAddress(bridge) !== STANDARD_BRIDGE) why.push(`a bridge, ${bridge}, may mint and burn it`);
  if (why.length > 0) verdict = "controlled";
  else if (bridge !== null) verdict = "standard-bridge";
  const text = verdict === "controlled" ? why.join("; ") : verdict === "standard-bridge"
    ? "the OP Stack's standard bridge mints and burns it on deposits and withdrawals, as every bridged token on HSK Chain"
    : "no owner, pause switch, proxy or bridge"; // prettier-ignore
  return {
    controls: {
      owner: owned ? owner : null,
      paused,
      bridge,
      implementation,
      implementationCodeHash,
      verdict,
      why: text,
    },
    codeHash,
  };
}

export interface CheckOptions {
  /** The vault that will trade the token: one vector buys and sells as it. */
  readonly vault?: Address;
  /** The fork block; the latest when absent. */
  readonly at?: bigint;
}

/** The check for `pool`'s asset against USDT on a fork of `upstream`. */
export async function checkToken(
  net: NetworkConfig,
  upstream: string,
  pool: Address,
  options: CheckOptions = {},
): Promise<Safety> {
  const fork = new AnvilFork(upstream, net.chainId, options.at);
  await fork.start();
  try {
    const p = { address: pool, abi: v3PoolAbi } as const;
    const [t0, t1, fee] = await Promise.all([
      fork.pub.readContract({ ...p, functionName: "token0" }),
      fork.pub.readContract({ ...p, functionName: "token1" }),
      fork.pub.readContract({ ...p, functionName: "fee" }),
    ]);
    const usdt = net.tokens.USDT;
    if (usdt === undefined) throw new Error(`chain ${net.chainId} has no USDT in its table`);
    const quoteToken = usdt.address;
    if (t0 !== quoteToken && t1 !== quoteToken) throw new Error(`${pool} does not trade against USDT`);
    const fromFactory = await fork.pub.readContract({ address: net.contracts.v3Factory, abi: v3FactoryAbi,
      functionName: "getPool", args: [t0, t1, fee] }); // prettier-ignore
    if (fromFactory !== pool) throw new Error(`${pool} was not created by HSKSwap's factory`);
    const token = t0 === quoteToken ? t1 : t0;
    const one = 10n ** BigInt(usdt.decimals);
    const c: Case = { fork, net, pool, token, quoteToken, fee };
    const plans: Plan[] = [
      { label: "10 USDT, a fresh holder", quoteIn: 10n * one, hold: false },
      { label: "100 USDT, a fresh holder", quoteIn: 100n * one, hold: false },
      { label: "1,000 USDT, a fresh holder", quoteIn: 1_000n * one, hold: false },
      { label: "10 USDT, held an hour before the sale", quoteIn: 10n * one, hold: true },
      ...(options.vault === undefined
        ? []
        : [{ label: "10 USDT, as the vault", quoteIn: 10n * one, holder: options.vault, hold: false }]),
    ];
    const vectors: Vector[] = [];
    for (const plan of plans) {
      let attempts = 0;
      let result: Measured | null = null;
      // a measured defect is an answer and is never retried; only the test failing to finish is run again
      while (result === null && attempts <= RETRIES) {
        attempts++;
        const pristine = await fork.snapshot();
        try {
          result = await vector(c, plan);
        } catch (e) {
          if (attempts > RETRIES) {
            result = { label: plan.label, holder: plan.holder ?? quoteToken, quoteIn: plan.quoteIn.toString(),
              quotedOut: "0", received: "0", buyDevBps: null, transferDevBps: null, quotedBack: "0",
              receivedBack: "0", sellDevBps: null, outcome: "inconclusive", reason: firstLine(e) }; // prettier-ignore
          }
        } finally {
          await fork.revert(pristine);
        }
      }
      vectors.push({ ...(result as Measured), attempts });
    }
    // every vector was reverted, so the fork's latest state is its pristine state at the fork block; anvil serves state
    // at that block number poorly once it has mined past it, so read it as the latest
    const { controls, codeHash } = await readControls(fork, token);
    const reasons = vectors.filter((v) => v.outcome !== "ok").map((v) => `${v.label}: ${v.reason}`);
    if (controls.verdict === "controlled")
      reasons.push(`the token can be changed without changing its code: ${controls.why}`);
    const conclusive = vectors.every((v) => v.outcome !== "inconclusive");
    return {
      chainId: net.chainId, token, pool, quoteToken, forkBlock: fork.forkBlock.toString(),
      forkBlockHash: fork.forkBlockHash, tokenCodeHash: codeHash, method: "fork-buy-transfer-hold-sell-v2",
      toleranceBps: TOLERANCE_BPS, vectors, controls, conclusive, safe: conclusive && reasons.length === 0, reasons,
      checkedAt: new Date().toISOString(),
    }; // prettier-ignore
  } finally {
    fork.stop();
  }
}
