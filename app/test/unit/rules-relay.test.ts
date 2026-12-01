// The owner's signed rule on the server (HUMAN 14): the EIP-712 type is the vault's, a good signature is accepted,
// another signer's and a malformed rule are refused before anything is sent, and the gateway's answers are said plainly.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { RULE_TYPES, ruleDigest, ruleTypedData } from "../../src/lib/rules/typed";
import type { RuleTerms } from "../../src/lib/rules/types";
import { ruleFromWire, ruleToWire } from "../../src/lib/rules/wire";
import { ruleProblem } from "../../src/lib/rules/valid";
import { checkRuleSigned, RuleRefused, RuleUnavailable, storeRule } from "../../src/server/rules";
import { facts, NOW, POOL_A, POOL_B, VAULT } from "../support/rulesFacts";

const owner = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const rule: RuleTerms = {
  pool: POOL_A,
  buy: true,
  limitTick: -318_123,
  total: 20_000_000n,
  maxPerFill: 10_000_000n,
  minInterval: 3_600,
  expiry: BigInt(NOW + 86_400),
  salt: 12_345n,
};
const f = { ...facts({ owner: owner.address, epoch: 2n }) };
const sign = (who: typeof owner, r: RuleTerms, epoch: bigint): Promise<Hex> =>
  who.signTypedData(ruleTypedData(r, { chainId: f.chainId, vault: VAULT, epoch }));
// the public client's verification, as an account does it: by recovery
const client = { verifyTypedData: (p: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(p) } as never;

describe("the rule's EIP-712 type is the vault's", () => {
  it("is the same type string as MandateRules.RULE_TYPEHASH", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../../contracts/src/libraries/MandateRules.sol", import.meta.url)),
      "utf8",
    );
    const body = /RULE_TYPEHASH = keccak256\(([\s\S]*?)\);/.exec(src)?.[1] ?? "";
    const solidity = [...body.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join("");
    const ours = `Rule(${RULE_TYPES.Rule.map((x) => `${x.type} ${x.name}`).join(",")})`;
    expect(ours).toBe(solidity);
  });

  it("a rule's id changes with every field and with the epoch", () => {
    const base = ruleDigest(rule, { chainId: 133, vault: VAULT, epoch: 0n });
    const others = [
      { ...rule, buy: false },
      { ...rule, limitTick: rule.limitTick + 1 },
      { ...rule, total: rule.total + 1n },
      { ...rule, maxPerFill: rule.maxPerFill - 1n },
      { ...rule, minInterval: 1 },
      { ...rule, expiry: rule.expiry + 1n },
      { ...rule, salt: 1n },
      { ...rule, pool: POOL_B },
    ].map((r) => ruleDigest(r, { chainId: 133, vault: VAULT, epoch: 0n }));
    others.push(ruleDigest(rule, { chainId: 133, vault: VAULT, epoch: 1n }));
    others.push(ruleDigest(rule, { chainId: 177, vault: VAULT, epoch: 0n }));
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });
});

describe("a signed rule is checked before it leaves the app", () => {
  it("accepts the owner's signature at the current epoch", async () => {
    await expect(checkRuleSigned(client, f, rule, await sign(owner, rule, 2n))).resolves.toBeUndefined();
  });

  it("refuses another signer's signature", async () => {
    const e = await checkRuleSigned(client, f, rule, await sign(stranger, rule, 2n)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RuleRefused);
    expect((e as RuleRefused).said.en).toBe("The signature is not the vault owner's over this rule.");
  });

  it("refuses the owner's signature over a different rule", async () => {
    const signed = await sign(owner, rule, 2n);
    const e = await checkRuleSigned(client, f, { ...rule, total: 2_000_000_000n }, signed).catch((x: unknown) => x);
    expect((e as RuleRefused).said.en).toContain("not the vault owner's");
  });

  it("says a signature made before Stop every rule is out of date", async () => {
    const e = await checkRuleSigned(client, f, rule, await sign(owner, rule, 1n)).catch((x: unknown) => x);
    expect((e as RuleRefused).said.en).toContain("before “Stop every rule”");
    expect((e as RuleRefused).said.ko).toContain("모든 규칙 멈추기");
  });

  it("refuses a signature over a later epoch than the vault's", async () => {
    const e = await checkRuleSigned(client, f, rule, await sign(owner, rule, 3n)).catch((x: unknown) => x);
    expect((e as RuleRefused).said.en).toContain("not the vault owner's");
  });

  it("refuses a malformed rule before looking at the signature", async () => {
    const verify = vi.fn();
    const spy = { verifyTypedData: verify } as never;
    const bad: [string, RuleTerms, string][] = [
      [
        "a pool the vault does not list",
        { ...rule, pool: "0x9999999999999999999999999999999999999999" },
        "does not list|not one this vault lists",
      ],
      ["no total", { ...rule, total: 0n }, "not complete"],
      ["no most-per-fill", { ...rule, maxPerFill: 0n }, "not complete"],
      ["a most-per-fill over the total", { ...rule, maxPerFill: 30_000_000n }, "not complete"],
      ["an end date already past", { ...rule, expiry: BigInt(NOW) }, "already ended"],
    ];
    for (const [what, r, said] of bad) {
      const e = await checkRuleSigned(spy, f, r, "0x00" as Hex).catch((x: unknown) => x);
      expect(e, what).toBeInstanceOf(RuleRefused);
      expect((e as RuleRefused).said.en, what).toMatch(new RegExp(said));
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it("finds each problem in plain words, in both languages", () => {
    expect(ruleProblem(rule, f)).toBeNull();
    const p = ruleProblem({ ...rule, total: 0n }, f);
    expect(p?.en).toBeTruthy();
    expect(p?.ko).toBeTruthy();
  });
});

describe("a rule across the wire", () => {
  it("travels as strings and comes back exactly", () => {
    const w = JSON.parse(JSON.stringify(ruleToWire(rule))) as unknown;
    expect(ruleFromWire(w)).toEqual(rule);
    expect(ruleToWire(rule)).toMatchObject({ total: "20000000", salt: "12345", limitTick: -318_123 });
  });

  it.each([
    ["not an object", null],
    ["an array", []],
    ["an extra field", { ...ruleToWire(rule), extra: 1 }],
    ["a pool that is not an address", { ...ruleToWire(rule), pool: "0x12" }],
    ["buy as a string", { ...ruleToWire(rule), buy: "true" }],
    ["a tick out of range", { ...ruleToWire(rule), limitTick: 900_000 }],
    ["a fractional tick", { ...ruleToWire(rule), limitTick: 1.5 }],
    ["a total as a number", { ...ruleToWire(rule), total: 20_000_000 }],
    ["a negative total", { ...ruleToWire(rule), total: "-1" }],
    ["an expiry past uint64", { ...ruleToWire(rule), expiry: (2n ** 64n).toString() }],
    ["a salt past uint256", { ...ruleToWire(rule), salt: (2n ** 256n).toString() }],
    ["an interval past uint32", { ...ruleToWire(rule), minInterval: 2 ** 32 }],
  ])("refuses %s", (_what, w) => {
    expect(() => ruleFromWire(w)).toThrow();
  });
});

describe("handing the rule to the gateway", () => {
  afterEach(() => vi.unstubAllGlobals());
  const g = { url: "http://gateway.test", token: "relay-token", feeCeilingWei: 0n };
  const sig = "0xabcd" as Hex;

  it("sends the rule with the relay token and returns its id", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ruleId: "0x" + "ab".repeat(32), stored: true }), { status: 200 });
    });
    const out = await storeRule(g, rule, sig, "buy 20 USDT of WHSK under 0.015");
    expect(out.ruleId).toBe("0x" + "ab".repeat(32));
    expect(calls[0]?.url).toBe("http://gateway.test/v1/rules");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer relay-token");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      rule: ruleToWire(rule),
      signature: sig,
      text: "buy 20 USDT of WHSK under 0.015",
    });
  });

  const answer = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));

  it("says the gateway's refusals in plain words", async () => {
    answer(403, { error: { code: "FORBIDDEN", message: "x" } });
    const e = await storeRule(g, rule, sig, "t").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RuleRefused);
    expect((e as RuleRefused).said.en).toContain("did not accept the signature");
    answer(400, { error: { code: "INVALID_PARAMS", message: "the rule has already expired" } });
    expect(((await storeRule(g, rule, sig, "t").catch((x: unknown) => x)) as RuleRefused).said.en).toContain(
      "already expired",
    );
    answer(503, { error: { code: "NOT_READY", message: "engine off" } });
    expect(((await storeRule(g, rule, sig, "t").catch((x: unknown) => x)) as RuleRefused).said.en).toContain(
      "engine is off",
    );
  });

  it("says a gateway that cannot be reached, so the same signature can be sent again", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("ECONNREFUSED");
    });
    const e = await storeRule(g, rule, sig, "t").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RuleUnavailable);
    expect((e as RuleUnavailable).said.en).toContain("Your signature is still good");
    answer(502, {});
    expect(await storeRule(g, rule, sig, "t").catch((x: unknown) => x)).toBeInstanceOf(RuleUnavailable);
  });
});
