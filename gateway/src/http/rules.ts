// The owner's signed rules (PRD T4 and T9, HUMAN 14): the web app hands one over after the owner signs it, the agent
// reads them back and fills them. The gateway keeps a rule only when the vault's own digest of it carries the owner's
// signature, so nothing it stores can be filled by anyone but the owner's say; the vault checks the signature again
// on every fill. Each listing carries the rule's state read from the vault at the head, never a copy kept here.
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { termsToJson, termsFromJson, type RuleTerms } from "../engine/calls.js";
import type { Engine } from "../engine/engine.js";
import { toJson } from "./errors.js";
import { RuleSchema, ruleFromRequest } from "./intents.js";

/** The owner's words kept with a rule, so the agent and the record can say what was asked. */
const MAX_TEXT = 500;
const Signature = Type.String({ pattern: "^0x[0-9a-fA-F]{2,8192}$" });

export interface RuleView {
  readonly ruleId: Hex;
  readonly rule: RuleTerms;
  readonly signature: Hex;
  readonly text: string;
  readonly at: number;
  readonly filled: bigint;
  readonly lastFill: bigint;
  readonly cancelled: boolean;
  readonly expired: boolean;
  /** What is left to fill: the total less what the vault has counted. */
  readonly remaining: bigint;
}

export function registerRuleRoutes(app: FastifyInstance, engine: () => Engine | null): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const need = (): Engine => {
    const e = engine();
    if (e === null) throw new Error("NOT_READY: the agent's engine is off, so there is nobody to carry out a rule");
    return e;
  };

  typed.post(
    "/v1/rules",
    {
      schema: {
        body: Type.Object(
          { rule: RuleSchema, signature: Signature, text: Type.String({ maxLength: MAX_TEXT }) },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      const e = need();
      const rule = ruleFromRequest(req.body.rule);
      if (rule.total === 0n || rule.maxPerFill === 0n || rule.maxPerFill > rule.total)
        throw new Error("INVALID_PARAMS: a rule needs a total, and a most-per-fill no larger than the total");
      const head = await e.chain.head();
      if (rule.expiry <= head.timestamp) throw new Error("INVALID_PARAMS: the rule has already expired");
      const pub = e.chain.public;
      const vault = e.wiring.vault;
      // the vault's own digest: the id the vault will use, and what the owner must have signed
      const [ruleId, owner] = await Promise.all([
        pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "ruleDigest", args: [rule] }),
        pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "owner" }),
      ]);
      const signature = req.body.signature.toLowerCase() as Hex;
      // an account's signature or a contract wallet's (ERC-1271), as the vault's SignatureChecker accepts
      const signed = await pub.verifyHash({ address: owner, hash: ruleId, signature });
      if (!signed) throw new Error("FORBIDDEN: the signature is not the vault owner's over this rule");
      e.journal.putRule(
        ruleId,
        termsToJson({ kind: "ruleFill", rule, signature, amountIn: 0n, minOut: 0n, deadline: 0n }),
        signature,
        req.body.text,
      );
      return toJson({ ruleId, stored: true });
    },
  );

  typed.get("/v1/rules", async () => {
    const e = need();
    const head = await e.chain.head();
    const pub = e.chain.public;
    const rows = e.journal.rules();
    const views: RuleView[] = await Promise.all(
      rows.map(async (row) => {
        const t = termsFromJson(row.rule_json);
        if (t.kind !== "ruleFill") throw new Error("a stored rule that is not a rule");
        const st = (await pub.readContract({
          address: e.wiring.vault,
          abi: mandateVaultAbi,
          functionName: "ruleState",
          args: [row.rule_id as Hex],
          blockNumber: head.number,
        })) as { filled: bigint; lastFill: bigint; cancelled: boolean };
        return {
          ruleId: row.rule_id as Hex,
          rule: t.rule,
          signature: row.signature as Hex,
          text: row.text,
          at: row.at,
          filled: st.filled,
          lastFill: st.lastFill,
          cancelled: st.cancelled,
          expired: t.rule.expiry < head.timestamp,
          remaining: t.rule.total > st.filled ? t.rule.total - st.filled : 0n,
        };
      }),
    );
    return toJson({ block: head.number, rules: views });
  });
}
