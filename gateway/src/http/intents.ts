// The engine's HTTP routes (research/harvest/CHAIN_LAYER_SPEC.md 4.2 "Execution"): submit an approved intent,
// idempotently by its approval id; read one or many; ask for one to stop; and a server-sent stream of every
// transition, with a sequence number to resume from.
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type, type Static } from "typebox";
import { getAddress, type Hex } from "viem";
import type { RuleTerms, Terms } from "../engine/calls.js";
import type { Engine } from "../engine/engine.js";
import type { IntentState } from "../engine/journal.js";
import { toJson } from "./errors.js";
import { isRelay } from "./scope.js";

const Address = Type.String({ pattern: "^0x[0-9a-fA-F]{40}$" });
const Bytes32 = Type.String({ pattern: "^0x[0-9a-fA-F]{64}$" });
const Uint = Type.String({ pattern: "^[0-9]{1,78}$" });

/** An owner's signed rule as the request carries it (`MandateVault.Rule`). */
export const RuleSchema = Type.Object(
  {
    pool: Type.String({ pattern: "^0x[0-9a-fA-F]{40}$" }),
    buy: Type.Boolean(),
    limitTick: Type.Integer({ minimum: -887_272, maximum: 887_272 }),
    total: Type.String({ pattern: "^[0-9]{1,78}$" }),
    maxPerFill: Type.String({ pattern: "^[0-9]{1,78}$" }),
    minInterval: Type.Integer({ minimum: 0, maximum: 4_294_967_295 }),
    expiry: Type.String({ pattern: "^[0-9]{1,20}$" }),
    salt: Type.String({ pattern: "^[0-9]{1,78}$" }),
  },
  { additionalProperties: false },
);

export function ruleFromRequest(r: Static<typeof RuleSchema>): RuleTerms {
  return {
    pool: getAddress(r.pool.toLowerCase()),
    buy: r.buy,
    limitTick: r.limitTick,
    total: BigInt(r.total),
    maxPerFill: BigInt(r.maxPerFill),
    minInterval: r.minInterval,
    expiry: BigInt(r.expiry),
    salt: BigInt(r.salt),
  };
}
const Small = (max: number) => Type.Integer({ minimum: 0, maximum: max });

const NoteSchema = Type.Object(
  {
    pool: Address,
    above: Type.Boolean(),
    levelTick: Type.Integer({ minimum: -887_272, maximum: 887_272 }),
    probBps: Small(10_000),
    horizon: Small(4_294_967_295),
    trade: Type.Boolean(),
  },
  { additionalProperties: false },
);

const MandateSchema = Type.Object(
  {
    version: Uint,
    expiry: Uint,
    maxTradeQuote: Uint,
    dailyNotionalQuote: Uint,
    dailyCostQuote: Uint,
    maxTradesPerDay: Small(65_535),
    cooldown: Small(4_294_967_295),
    maxAssetBps: Small(65_535),
    minCashBps: Small(65_535),
    maxSlippageBps: Small(65_535),
    maxSpotTwapBps: Small(65_535),
    maxRefDevBps: Small(65_535),
    maxImpactBps: Small(65_535),
    dailyLossBps: Small(65_535),
    minTradeProbBps: Small(65_535),
    stopLossBps: Small(65_535),
    trailingBps: Small(65_535),
    maxHolding: Small(4_294_967_295),
    takeProfitBps: Small(65_535),
    exitSlipBps: Small(65_535),
    twapWindow: Small(4_294_967_295),
    heartbeatTimeout: Small(4_294_967_295),
    closeOnHalt: Type.Boolean(),
  },
  { additionalProperties: false },
);

const TermsSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("commit"), commitHash: Bytes32, executionHash: Bytes32 },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("reveal"),
      id: Uint,
      note: NoteSchema,
      salt: Bytes32,
      text: Type.String({ maxLength: 2_000 }),
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal("settle"), id: Uint }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("settleUnrevealed"), id: Uint }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal("refUpdate"),
      pool: Address,
      tick: Type.Integer({ minimum: -887_272, maximum: 887_272 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("swap"),
      trade: Type.Object(
        { pool: Address, buy: Type.Boolean(), amountIn: Uint, minOut: Uint, deadline: Uint, decisionId: Uint },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("ruleFill"),
      rule: RuleSchema,
      signature: Type.String({ pattern: "^0x[0-9a-fA-F]{2,8192}$" }),
      amountIn: Uint,
      minOut: Uint,
      deadline: Uint,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("arb"),
      arb: Type.Object(
        {
          asset: Address,
          buy: Type.Object(
            { kind: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)]), pool: Address },
            { additionalProperties: false },
          ),
          buyFactory: Address,
          sell: Type.Object(
            { kind: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)]), pool: Address },
            { additionalProperties: false },
          ),
          sellFactory: Address,
          amountIn: Uint,
          minProfit: Uint,
          deadline: Uint,
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal("heartbeat") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("stopOut"), asset: Address, maxSliceIn: Uint }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("checkpoint") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("reconcile"), token: Address }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal("anchor"), root: Bytes32, fromRecord: Uint, toRecord: Uint },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal("pauseEntries"), reason: Bytes32 }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("tighten"), mandate: MandateSchema }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal("mandateWithSig"),
      mandate: MandateSchema,
      deadline: Uint,
      // 65-byte ECDSA, or an ERC-1271 wallet's signature (bounded)
      signature: Type.String({ pattern: "^0x([0-9a-fA-F]{2}){1,1024}$" }),
    },
    { additionalProperties: false },
  ),
]);

const SubmitSchema = Type.Object(
  {
    approvalId: Bytes32,
    terms: TermsSchema,
    feeCeilingWei: Uint,
    deadlineUnix: Type.Integer({ minimum: 1, maximum: 2 ** 40 }),
  },
  { additionalProperties: false },
);

/** Text the decision book will hash: a lone surrogate has no UTF-8 form, so no two programs could agree on it. */
function wellFormed(text: string): string {
  if (!text.isWellFormed()) throw new Error("INVALID_PARAMS: the text holds a lone surrogate");
  return text;
}

/** Terms from their JSON form: decimal strings become bigints, addresses are checksummed. */
export function termsFromRequest(t: Static<typeof TermsSchema>): Terms {
  switch (t.kind) {
    case "commit":
      return { kind: "commit", commitHash: t.commitHash as Hex, executionHash: t.executionHash as Hex };
    case "reveal":
      return {
        kind: "reveal",
        id: BigInt(t.id),
        note: { ...t.note, pool: getAddress(t.note.pool.toLowerCase()) },
        salt: t.salt as Hex,
        text: wellFormed(t.text),
      };
    case "settle":
      return { kind: "settle", id: BigInt(t.id) };
    case "settleUnrevealed":
      return { kind: "settleUnrevealed", id: BigInt(t.id) };
    case "refUpdate":
      return { kind: "refUpdate", pool: getAddress(t.pool.toLowerCase()), tick: t.tick };
    case "swap":
      return {
        kind: "swap",
        trade: {
          pool: getAddress(t.trade.pool.toLowerCase()),
          buy: t.trade.buy,
          amountIn: BigInt(t.trade.amountIn),
          minOut: BigInt(t.trade.minOut),
          deadline: BigInt(t.trade.deadline),
          decisionId: BigInt(t.trade.decisionId),
        },
      };
    case "ruleFill":
      return {
        kind: "ruleFill",
        rule: ruleFromRequest(t.rule),
        signature: t.signature.toLowerCase() as Hex,
        amountIn: BigInt(t.amountIn),
        minOut: BigInt(t.minOut),
        deadline: BigInt(t.deadline),
      };
    case "arb": {
      const a = t.arb;
      const addr = (x: string) => getAddress(x.toLowerCase());
      return {
        kind: "arb",
        arb: {
          asset: addr(a.asset),
          buy: { kind: a.buy.kind, pool: addr(a.buy.pool) },
          buyFactory: addr(a.buyFactory),
          sell: { kind: a.sell.kind, pool: addr(a.sell.pool) },
          sellFactory: addr(a.sellFactory),
          amountIn: BigInt(a.amountIn),
          minProfit: BigInt(a.minProfit),
          deadline: BigInt(a.deadline),
        },
      };
    }
    case "heartbeat":
      return { kind: "heartbeat" };
    case "stopOut":
      return { kind: "stopOut", asset: getAddress(t.asset.toLowerCase()), maxSliceIn: BigInt(t.maxSliceIn) };
    case "checkpoint":
      return { kind: "checkpoint" };
    case "reconcile":
      return { kind: "reconcile", token: getAddress(t.token.toLowerCase()) };
    case "anchor":
      return { kind: "anchor", root: t.root as Hex, fromRecord: BigInt(t.fromRecord), toRecord: BigInt(t.toRecord) };
    case "pauseEntries":
      return { kind: "pauseEntries", reason: t.reason as Hex };
    case "tighten":
      return {
        kind: "tighten",
        mandate: {
          ...t.mandate,
          version: BigInt(t.mandate.version),
          expiry: BigInt(t.mandate.expiry),
          maxTradeQuote: BigInt(t.mandate.maxTradeQuote),
          dailyNotionalQuote: BigInt(t.mandate.dailyNotionalQuote),
          dailyCostQuote: BigInt(t.mandate.dailyCostQuote),
        },
      };
    case "mandateWithSig":
      return {
        kind: "mandateWithSig",
        mandate: {
          ...t.mandate,
          version: BigInt(t.mandate.version),
          expiry: BigInt(t.mandate.expiry),
          maxTradeQuote: BigInt(t.mandate.maxTradeQuote),
          dailyNotionalQuote: BigInt(t.mandate.dailyNotionalQuote),
          dailyCostQuote: BigInt(t.mandate.dailyCostQuote),
        },
        deadline: BigInt(t.deadline),
        signature: t.signature as Hex,
      };
  }
}

const STATES = new Set<string>([
  "PLANNED",
  "VERIFIED",
  "SIMULATED",
  "NONCE_ASSIGNED",
  "SIGNED",
  "BROADCAST",
  "PENDING",
  "INCLUDED",
  "INCLUDED_REVERTED",
  "SAFE",
  "FINAL",
  "FINAL_REVERTED",
  "REJECTED",
  "EXPIRED_UNSENT",
  "CANCELLING",
  "CANCELLED",
  "UNKNOWN",
  "CONFLICT",
]);

/** Open event streams, process-wide, and the most allowed: each holds a timer and a socket. */
let streams = 0;
const MAX_STREAMS = 16;
/** Events written per pass at most, so one stream far behind cannot hold the process. */
const STREAM_BATCH = 500;

export function registerIntentRoutes(
  app: FastifyInstance,
  engine: () => Engine | null,
  chainId: number,
  prefix = "/v1",
): void {
  const typed = app.withTypeProvider<TypeBoxTypeProvider>();
  const need = (): Engine => {
    const e = engine();
    if (e === null) throw new Error(`NOT_READY: no key is configured for ${prefix}; that engine is off`);
    return e;
  };

  typed.post(`${prefix}/intents`, { schema: { body: SubmitSchema } }, async (req, reply) => {
    // the relay token's limit comes first, before anything about the engine is said
    if (isRelay(req) && req.body.terms.kind !== "mandateWithSig") {
      throw new Error("FORBIDDEN: the relay token relays only an owner-signed mandate");
    }
    const e = need();
    const key = req.headers["idempotency-key"];
    if (key !== req.body.approvalId)
      throw new Error("INVALID_PARAMS: the Idempotency-Key header must equal the approval id");
    const before = e.journal.intents().length;
    const intent = e.submit({
      approvalId: req.body.approvalId as Hex,
      terms: termsFromRequest(req.body.terms),
      feeCeilingWei: BigInt(req.body.feeCeilingWei),
      deadlineUnix: req.body.deadlineUnix,
    });
    reply.code(e.journal.intents().length > before ? 202 : 200);
    return toJson({ chainId, intentId: intent.intent_id, state: intent.state });
  });

  typed.get(
    `${prefix}/intents/:id`,
    { schema: { params: Type.Object({ id: Bytes32 }, { additionalProperties: false }) } },
    async (req) => {
      const e = need();
      const intent = e.journal.intent(req.params.id);
      if (intent === undefined) throw new Error(`UNKNOWN_INTENT: ${req.params.id}`);
      return toJson({
        chainId,
        intent,
        attempts: e.journal.attempts(intent.intent_id).map(({ raw_tx: _raw, ...a }) => a),
        transitions: e.journal.transitions(intent.intent_id),
        fill: e.journal.fill(intent.intent_id) ?? null,
        halted: e.halted() ?? null,
      });
    },
  );

  typed.get(
    `${prefix}/intents`,
    {
      schema: {
        querystring: Type.Object(
          { state: Type.Optional(Type.String({ maxLength: 20 })) },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      const e = need();
      const state = req.query.state;
      if (state !== undefined && !STATES.has(state)) throw new Error(`INVALID_PARAMS: ${state} is not an intent state`);
      const rows = e.journal.intents(state === undefined ? {} : { state: state as IntentState });
      return toJson({
        chainId,
        // the web-facing app sees what a trade is and where it stands, never its terms: a compromised app must not
        // learn a swap's size and limits before it is broadcast (F7 security review)
        intents: isRelay(req)
          ? rows.map((r) => ({
              intent_id: r.intent_id,
              kind: r.kind,
              state: r.state,
              created_at: r.created_at,
              updated_at: r.updated_at,
            }))
          : rows,
        halted: e.halted() ?? null,
      });
    },
  );

  typed.post(
    `${prefix}/intents/:id/cancel`,
    { schema: { params: Type.Object({ id: Bytes32 }, { additionalProperties: false }) } },
    async (req, reply) => {
      const intent = need().requestCancel(req.params.id);
      reply.code(202);
      return toJson({ chainId, intentId: intent.intent_id, state: intent.state });
    },
  );

  // PRD P9: the operator's halt. It is a flag in the engine's journal, so a restarted process comes back halted; only an
  // explicit, recorded clear lifts it. While halted the engine assigns no nonce to anything.
  typed.post(
    `${prefix}/halt`,
    {
      schema: {
        body: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }),
      },
    },
    async (req) => {
      const e = need();
      e.halt(`OPERATOR: ${req.body.reason}`);
      return toJson({ chainId, halted: e.halted() ?? null });
    },
  );

  typed.post(
    `${prefix}/halt/clear`,
    {
      schema: {
        body: Type.Object({ by: Type.String({ minLength: 1, maxLength: 100 }) }, { additionalProperties: false }),
      },
    },
    async (req) => {
      const e = need();
      if (e.safetyHalt()) {
        throw new Error(
          "FORBIDDEN: this halt is for a suspected key compromise; it is cleared only on the gateway's machine, " +
            "with `pnpm --filter @daruma/gateway clear-halt --journal <file> --by <name>`, after the key is checked",
        );
      }
      e.clearHalt(req.body.by);
      return toJson({ chainId, halted: e.halted() ?? null });
    },
  );

  typed.get(
    `${prefix}/events`,
    {
      schema: {
        querystring: Type.Object(
          { after: Type.Optional(Type.String({ pattern: "^[0-9]{1,15}$" })) },
          { additionalProperties: false },
        ),
      },
    },
    async (req, reply) => {
      const e = need();
      if (streams >= MAX_STREAMS) {
        throw new Error(`RATE_LIMITED: at most ${MAX_STREAMS} event streams at once`);
      }
      const header = req.headers["last-event-id"];
      let seq = Number(typeof header === "string" && /^[0-9]{1,15}$/.test(header) ? header : (req.query.after ?? "0"));
      // the stream is written by hand from here: Fastify must not also try to send a reply
      reply.hijack();
      streams++;
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      let waiting = false;
      const push = (): void => {
        // a reader that is not keeping up gets nothing more until its buffer drains; it resumes from its last id
        if (waiting || reply.raw.destroyed) return;
        for (const ev of e.journal.eventsSince(seq, STREAM_BATCH)) {
          seq = ev.seq;
          if (
            !reply.raw.write(`id: ${ev.seq}
event: ${ev.type}
data: ${ev.payload}

`)
          ) {
            waiting = true;
            reply.raw.once("drain", () => {
              waiting = false;
            });
            return;
          }
        }
      };
      push();
      const timer = setInterval(push, 1_000);
      req.raw.on("close", () => {
        clearInterval(timer);
        streams--;
      });
    },
  );
}
