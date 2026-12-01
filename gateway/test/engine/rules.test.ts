// HUMAN 14 option 1 on a local fork with the real contracts: the owner signs a rule once, the gateway keeps it only
// with the owner's signature over the vault's own digest, and the agent's engine fills it through `swapByRule`; the
// fill is booked from three agreeing records and the vault counts it against the rule.
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { RuleTerms } from "../../src/engine/calls.js";
import { Engine } from "../../src/engine/engine.js";
import { Journal, type IntentState } from "../../src/engine/journal.js";
import { registerRuleRoutes } from "../../src/http/rules.js";
import { ACCOUNTS, approvalId, Chain, tempJournalPath } from "./harness.js";

const POOL = getAddress("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC");
const USDT = getAddress("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029");
const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function token0() view returns (address)",
]);

let chain: Chain;

/** Tick the engine, mining between passes, until the intent reaches one of `until`. */
async function drive(engine: Engine, id: string, until: readonly IntentState[], passes = 30): Promise<IntentState> {
  for (let n = 0; n < passes; n++) {
    await engine.tick();
    const s = engine.journal.intent(id)?.state;
    if (s !== undefined && until.includes(s)) return s;
    await chain.mine(1);
  }
  return engine.journal.intent(id)?.state ?? "PLANNED";
}

beforeAll(async () => {
  chain = await Chain.start(18609);
}, 900_000);

afterAll(() => chain?.stop());

/** A buy rule whose price limit is `ticks` past the pool's price on the side that lets a buy through. */
async function buyRule(ticks: number, total: bigint, maxPerFill: bigint, salt: bigint): Promise<RuleTerms> {
  const pub = chain.client().public;
  const [slot0, token0] = await Promise.all([
    pub.readContract({ address: POOL, abi: POOL_ABI, functionName: "slot0" }),
    pub.readContract({ address: POOL, abi: POOL_ABI, functionName: "token0" }),
  ]);
  // the asset's price in quote rises with the tick when the asset is token0
  const assetIsToken0 = getAddress(token0) !== USDT;
  const head = await chain.client().head();
  return {
    pool: POOL,
    buy: true,
    limitTick: assetIsToken0 ? slot0[1] + ticks : slot0[1] - ticks,
    total,
    maxPerFill,
    minInterval: 0,
    expiry: head.timestamp + 86_400n,
    salt,
  };
}

async function signRule(rule: RuleTerms, who: keyof typeof ACCOUNTS): Promise<{ id: Hex; signature: Hex }> {
  const id = (await chain.client().public.readContract({
    address: chain.wiring().vault,
    abi: mandateVaultAbi,
    functionName: "ruleDigest",
    args: [rule],
  })) as Hex;
  return { id, signature: await ACCOUNTS[who].sign({ hash: id }) };
}

const asRequest = (r: RuleTerms) => ({
  ...r,
  total: r.total.toString(),
  maxPerFill: r.maxPerFill.toString(),
  expiry: r.expiry.toString(),
  salt: r.salt.toString(),
});

describe("an owner's signed rule", () => {
  it("is kept only with the owner's signature, and listed with the vault's own count", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    const app = Fastify();
    registerRuleRoutes(app, () => engine);
    const rule = await buyRule(200, 20_000_000n, 10_000_000n, 1n);
    const { id, signature } = await signRule(rule, "owner");

    // a stranger's signature, and the owner's over another rule, are refused and nothing is kept
    const forged = await signRule(rule, "stranger");
    const refused = await app.inject({
      method: "POST",
      url: "/v1/rules",
      payload: { rule: asRequest(rule), signature: forged.signature, text: "buy" },
    });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    const swapped = await app.inject({
      method: "POST",
      url: "/v1/rules",
      payload: { rule: asRequest({ ...rule, total: 999_000_000n }), signature, text: "buy" },
    });
    expect(swapped.statusCode).toBeGreaterThanOrEqual(400);
    expect(journal.rules()).toHaveLength(0);

    const kept = await app.inject({
      method: "POST",
      url: "/v1/rules",
      payload: { rule: asRequest(rule), signature, text: "buy WHSK up to 20 USDT, 10 at a time" },
    });
    expect(kept.statusCode).toBe(200);
    expect((kept.json() as { ruleId: string }).ruleId.toLowerCase()).toBe(id.toLowerCase());
    const listed = (await app.inject({ method: "GET", url: "/v1/rules" })).json() as {
      rules: { ruleId: string; filled: string; remaining: string; cancelled: boolean; text: string }[];
    };
    expect(listed.rules).toHaveLength(1);
    expect(listed.rules[0]).toMatchObject({
      ruleId: id.toLowerCase(),
      filled: "0",
      remaining: "20000000",
      cancelled: false,
      text: "buy WHSK up to 20 USDT, 10 at a time",
    });
    await app.close();
  });

  it("is filled by the agent's engine through the vault, booked from three records, and counted by the vault", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    await chain.refreshReference();
    const rule = await buyRule(200, 20_000_000n, 10_000_000n, 2n);
    const { id, signature } = await signRule(rule, "owner");
    const pub = chain.client().public;
    const head = await chain.client().head();
    const deadline = head.timestamp + 100n;
    // the vault's own plan for this fill: its floor is the stricter of the vault's and the owner's price
    const plan = (await pub.readContract({
      address: chain.wiring().vault,
      abi: mandateVaultAbi,
      functionName: "checkRuleFill",
      args: [rule, 5_000_000n, 0n, deadline],
      account: ACCOUNTS.agent.address,
    })) as { minOut: bigint };
    expect(plan.minOut).toBeGreaterThan(0n);

    const fill = engine.submit({
      approvalId: approvalId("rule-fill-1"),
      terms: { kind: "ruleFill", rule, signature, amountIn: 5_000_000n, minOut: plan.minOut, deadline },
      feeCeilingWei: 10n ** 18n,
      deadlineUnix: Number(deadline),
    });
    expect(["INCLUDED", "SAFE", "FINAL"]).toContain(await drive(engine, fill.intent_id, ["INCLUDED", "SAFE", "FINAL"]));
    const booked = journal.fill(fill.intent_id);
    expect(booked?.verdict).toBe("CONFIRMED");
    expect(booked?.amount_in).toBe("5000000");
    expect(BigInt(booked?.amount_out ?? "0")).toBeGreaterThanOrEqual(plan.minOut);

    const st = (await pub.readContract({
      address: chain.wiring().vault,
      abi: mandateVaultAbi,
      functionName: "ruleState",
      args: [id],
    })) as { filled: bigint; cancelled: boolean };
    expect(st.filled).toBe(5_000_000n);
    expect(st.cancelled).toBe(false);
  });

  it("is refused before signing without a minimum out, and in simulation when the signature is not the owner's", async () => {
    const journal = new Journal(tempJournalPath(), "177:agent", "test-process");
    const engine = new Engine({ client: chain.client(), journal, wiring: chain.wiring(), signer: ACCOUNTS.agent });
    const rule = await buyRule(200, 20_000_000n, 10_000_000n, 3n);
    const own = await signRule(rule, "owner");
    const forged = await signRule(rule, "stranger");
    const head = await chain.client().head();
    const deadline = head.timestamp + 100n;
    for (const [label, signature, minOut] of [
      ["no-floor", own.signature, 0n],
      ["forged", forged.signature, 1n],
    ] as const) {
      const sent = engine.submit({
        approvalId: approvalId(`rule-fill-${label}`),
        terms: { kind: "ruleFill", rule, signature, amountIn: 5_000_000n, minOut, deadline },
        feeCeilingWei: 10n ** 18n,
        deadlineUnix: Number(deadline),
      });
      expect(await drive(engine, sent.intent_id, ["REJECTED", "INCLUDED"], 6), label).toBe("REJECTED");
      expect(journal.attempts(sent.intent_id), label).toHaveLength(0);
    }
    const reasons = journal.intents().map((i) => journal.transitions(i.intent_id).at(-1)?.reason ?? "");
    expect(reasons.join(" | ")).toMatch(/minimum out/);
    expect(reasons.join(" | ")).toMatch(/BadSignature/);
  });
});

export type { Address };
