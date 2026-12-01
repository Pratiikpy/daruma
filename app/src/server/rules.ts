/**
 * The owner's signed rules on the server (HUMAN 14). The app holds no key and only the gateway's relay token, which opens
 * nothing but handing over a rule and listing them (`gateway/src/http/scope.ts`). Before a signed rule leaves the app it is
 * checked: the rule is well formed, its pool is one the vault lists, and the signature is the vault owner's over exactly
 * this rule at the vault's current rule epoch (ERC-1271 wallets too). The gateway checks the signature again against the
 * vault's own digest, and the vault checks it on every fill.
 *
 * The facts a rule is built against (the pools with their token order, decimals and price now, the epoch, the owner) are
 * read at one block, shared with the controls' read.
 */
import "server-only";
import {
  erc20Abi,
  getAddress,
  parseAbi,
  type Address,
  type ContractFunctionParameters,
  type Hex,
  type PublicClient,
} from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { Bilingual } from "../lib/i18n";
import { ruleProblem } from "../lib/rules/valid";
import { ruleTypedData } from "../lib/rules/typed";
import type { RuleFacts, RulePool, RuleTerms } from "../lib/rules/types";
import { ruleToWire } from "../lib/rules/wire";
import { readControlFacts } from "./controls";
import type { GatewayConfig } from "./relay";

/** The vault, or the owner's own words, refuses this rule: it cannot be kept as sent. */
export class RuleRefused extends Error {
  constructor(readonly said: Bilingual) {
    super(said.en);
  }
}
/** The gateway or the chain could not be asked: nothing was decided, nothing was kept. */
export class RuleUnavailable extends Error {
  constructor(readonly said: Bilingual) {
    super(said.en);
  }
}

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);

interface Static {
  readonly assetDecimals: number;
  readonly assetIsToken0: boolean;
}

/** What never changes for a listed pool, read once. */
const statics = new WeakMap<PublicClient, Map<string, Static>>();

async function staticsFor(
  client: PublicClient,
  vault: Address,
  pools: readonly Address[],
  at: bigint,
): Promise<Static[]> {
  const known = statics.get(client) ?? new Map<string, Static>();
  statics.set(client, known);
  const key = (p: Address) => `${vault}:${p}`;
  const missing = pools.filter((p) => !known.has(key(p)));
  if (missing.length > 0) {
    const cfgs = await client.multicall({
      contracts: missing.map(
        (p) => ({ address: vault, abi: mandateVaultAbi, functionName: "pools", args: [p] }) as const,
      ),
      allowFailure: false,
      blockNumber: at,
    });
    const decimals = await client.multicall({
      contracts: cfgs.map((c) => ({ address: c.asset, abi: erc20Abi, functionName: "decimals" }) as const),
      allowFailure: false,
      blockNumber: at,
    });
    missing.forEach((p, k) => {
      const c = cfgs[k];
      if (c === undefined) return;
      known.set(key(p), { assetDecimals: Number(decimals[k]), assetIsToken0: c.assetIsToken0 });
    });
  }
  return pools.map((p) => {
    const s = known.get(key(p));
    if (s === undefined) throw new Error(`pool ${p} was not read`);
    return s;
  });
}

/** The vault as a rule sees it, at the head: the controls' facts, each pool's token order and price now, and the epoch. */
export async function readRuleFacts(client: PublicClient, vault: Address): Promise<RuleFacts> {
  const f = await readControlFacts(client, vault);
  const v = getAddress(vault);
  const pools = f.assets.map((a) => getAddress(a.pool));
  const fixed = await staticsFor(client, v, pools, f.block);
  // a mixed list: the epoch first, then each pool's price
  const calls: ContractFunctionParameters[] = [
    { address: v, abi: mandateVaultAbi, functionName: "ruleEpoch" },
    ...pools.map((p) => ({ address: p, abi: POOL_ABI, functionName: "slot0" })),
  ];
  const reads = await client.multicall({
    contracts: calls,
    allowFailure: true,
    blockNumber: f.block,
  });
  const [epoch, ...prices] = reads;
  if (epoch === undefined || epoch.status !== "success") throw new Error("the vault's rule epoch was not read");
  const listed: RulePool[] = f.assets.map((a, k) => {
    const s = fixed[k];
    const p = prices[k];
    return {
      pool: pools[k] as Address,
      symbol: a.symbol,
      assetDecimals: s?.assetDecimals ?? 18,
      assetIsToken0: s?.assetIsToken0 ?? false,
      enabled: a.enabled,
      sellOnly: a.sellOnly,
      tick:
        p !== undefined && p.status === "success"
          ? Number((p.result as unknown as readonly [bigint, number])[1])
          : null,
    };
  });
  return {
    chainId: f.chainId,
    vault: v,
    owner: f.owner,
    guardian: f.guardian,
    epoch: BigInt(epoch.result as unknown as bigint | number),
    now: f.blockTime,
    quoteSymbol: f.quoteSymbol,
    quoteDecimals: f.quoteDecimals,
    maxTradeQuote: f.mandate.maxTradeQuote,
    entriesPaused: f.entriesPaused,
    pools: listed,
  };
}

/** How many earlier epochs are tried to say "signed before Stop every rule" instead of "not yours". */
const EARLIER_EPOCHS = 8;

/**
 * Every check before a signed rule leaves the app; throws `RuleRefused` with the reason in plain words. `client` need
 * only verify a typed-data signature, which an account does by recovery and a contract wallet by ERC-1271.
 */
export async function checkRuleSigned(
  client: Pick<PublicClient, "verifyTypedData">,
  f: Pick<RuleFacts, "chainId" | "vault" | "owner" | "epoch" | "now" | "pools">,
  rule: RuleTerms,
  signature: Hex,
): Promise<void> {
  const bad = ruleProblem(rule, f);
  if (bad !== null) throw new RuleRefused(bad);
  const verify = (epoch: bigint) =>
    client.verifyTypedData({
      address: f.owner,
      ...ruleTypedData(rule, { chainId: f.chainId, vault: f.vault, epoch }),
      signature,
    });
  if (await verify(f.epoch)) return;
  for (let back = 1n; back <= BigInt(EARLIER_EPOCHS) && back <= f.epoch; back++) {
    if (await verify(f.epoch - back)) {
      throw new RuleRefused({
        en: "This was signed before “Stop every rule” was pressed, so the vault no longer accepts it. Say the rule again and sign the new card.",
        ko: "“모든 규칙 멈추기” 이전에 서명한 것이라 금고가 더 이상 받지 않습니다. 규칙을 다시 말하고 새 카드에 서명해 주세요.",
      });
    }
  }
  throw new RuleRefused({
    en: "The signature is not the vault owner's over this rule.",
    ko: "이 규칙에 대한 금고 소유자의 서명이 아닙니다.",
  });
}

const GATEWAY_DOWN: Bilingual = {
  en: "The gateway could not be reached, so nothing was kept. Your signature is still good: try again.",
  ko: "게이트웨이에 연결하지 못해 아무것도 보관하지 않았습니다. 서명은 그대로 유효하니 다시 시도해 주세요.",
};

function headers(g: GatewayConfig): Record<string, string> {
  return { "content-type": "application/json", ...(g.token ? { authorization: `Bearer ${g.token}` } : {}) };
}

/** The gateway's refusal in plain words: an error envelope carries a code and a message. */
function gatewayReason(status: number, body: { error?: { code?: string; message?: string } }): Bilingual {
  const code = body.error?.code;
  if (code === "FORBIDDEN")
    return {
      en: "The gateway did not accept the signature as the vault owner's over this rule. Nothing was kept.",
      ko: "게이트웨이가 이 규칙에 대한 금고 소유자의 서명으로 인정하지 않았습니다. 아무것도 보관하지 않았습니다.",
    };
  if (code === "INVALID_PARAMS")
    return {
      en: `The gateway found the rule malformed: ${body.error?.message ?? "invalid"}. Nothing was kept.`,
      ko: `게이트웨이가 규칙 형식이 잘못됐다고 합니다: ${body.error?.message ?? "invalid"}. 아무것도 보관하지 않았습니다.`,
    };
  if (code === "NOT_READY")
    return {
      en: "The agent's engine is off, so nobody is there to carry out a rule yet. Nothing was kept.",
      ko: "에이전트 엔진이 꺼져 있어 규칙을 실행할 주체가 없습니다. 아무것도 보관하지 않았습니다.",
    };
  return {
    en: `The gateway did not keep the rule (${code ?? status}). Nothing was kept.`,
    ko: `게이트웨이가 규칙을 보관하지 않았습니다(${code ?? status}). 아무것도 보관하지 않았습니다.`,
  };
}

/**
 * Hand the signed rule to the gateway, which keeps it for the agent. Sending the same rule twice keeps one: its id is
 * its digest, so a timed-out request can be sent again with the same signature.
 */
export async function storeRule(
  g: GatewayConfig,
  rule: RuleTerms,
  signature: Hex,
  text: string,
): Promise<{ ruleId: Hex }> {
  let res: Response;
  try {
    res = await fetch(`${g.url}/v1/rules`, {
      method: "POST",
      headers: headers(g),
      body: JSON.stringify({ rule: ruleToWire(rule), signature, text: text.slice(0, 500) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new RuleUnavailable(GATEWAY_DOWN);
  }
  const json = (await res.json().catch(() => ({}))) as { ruleId?: Hex; error?: { code?: string; message?: string } };
  if (res.status >= 500 && json.error?.code !== "NOT_READY") throw new RuleUnavailable(GATEWAY_DOWN);
  if (!res.ok || json.ruleId === undefined) throw new RuleRefused(gatewayReason(res.status, json));
  return { ruleId: json.ruleId };
}

/** The gateway's list of kept rules, as it sent it. */
export async function fetchRules(g: GatewayConfig): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${g.url}/v1/rules`, { headers: headers(g), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new RuleUnavailable({
      en: "The gateway could not be reached, so your rules cannot be listed just now. Your funds and rules are unaffected.",
      ko: "게이트웨이에 연결하지 못해 지금은 규칙 목록을 볼 수 없습니다. 자금과 규칙에는 영향이 없습니다.",
    });
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok || json === null) {
    throw new RuleUnavailable({
      en: `The gateway did not give the list of rules (${res.status}). Your funds and rules are unaffected.`,
      ko: `게이트웨이가 규칙 목록을 주지 않았습니다(${res.status}). 자금과 규칙에는 영향이 없습니다.`,
    });
  }
  return json;
}
