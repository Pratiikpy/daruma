// The gateway's HTTP contract (research/harvest/CHAIN_LAYER_SPEC.md section 4): Fastify with TypeBox schemas, unknown
// fields refused, every amount a decimal string of base units, every read reported with its block, one error envelope
// with a fixed code set. Bound to localhost; a bearer token is required when one is configured.
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { Type } from "typebox";
import { getAddress, type Address } from "viem";
import { readDepth, liquidityRanges } from "../reads/depth.js";
import { readGas } from "../reads/gas.js";
import { readAllowances, readBalances, readPools } from "../reads/pools.js";
import { readTwap } from "../reads/twap.js";
import { quote } from "../quote/service.js";
import type { Gateway } from "../service.js";
import { errorEnvelope, statusOf, toJson } from "./errors.js";
import { registerIntentRoutes } from "./intents.js";
import { registerRuleRoutes } from "./rules.js";
import { markRelay, relayMayCall } from "./scope.js";

const AddressString = Type.String({ pattern: "^0x[0-9a-fA-F]{40}$" });
const UintString = Type.String({ pattern: "^[0-9]{1,78}$" });
// query strings arrive as text: numbers in them are matched as digits and read after validation
const SecondsString = Type.String({ pattern: "^[0-9]{1,5}$" });
const BlockTag = Type.Optional(
  Type.Union([Type.Literal("latest"), Type.Literal("safe"), Type.Literal("finalized"), UintString]),
);

/** Compare a presented secret with the expected one in constant time. */
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_UINT256 = (1n << 256n) - 1n;

/** A base-unit amount from its decimal string: positive and within uint256. */
function amountOf(value: string): bigint {
  const n = BigInt(value);
  if (n <= 0n || n > MAX_UINT256) throw new Error(`INVALID_PARAMS: ${value} is not an amount from 1 to 2^256 - 1`);
  return n;
}

/** A count of seconds from a query string, from `min` to one day. */
function seconds(value: string, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > 86_400)
    throw new Error(`INVALID_PARAMS: ${value} is not a number of seconds from ${min} to 86400`);
  return n;
}

/** An address in any case, checksummed. */
export function addr(value: string): Address {
  return getAddress(value.toLowerCase());
}

export interface ServerOptions {
  /** Required on every route but `health` when set. */
  readonly token?: string;
  /**
   * A second, narrower token for the web-facing app: it opens only relaying an owner-signed mandate to the keeper and
   * reading where a relayed intent stands (`scope.ts`). Never the same as `token`.
   */
  readonly relayToken?: string;
  /**
   * Host names a request may name in its Host header. A page in a browser can rebind its own domain to 127.0.0.1;
   * its requests then carry that domain as Host, and are refused. Default: the loopback names.
   */
  readonly allowedHosts?: readonly string[];
}

const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];

/** The host name of a Host header, without its port. */
export function hostOf(header: string | undefined): string {
  if (header === undefined) return "";
  const h = header.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0] ?? "";
}

export function buildServer(gw: Gateway, options: ServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, allErrors: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();
  const chainId = gw.net.chainId;
  let requests = 0;

  app.addHook("onRequest", async (req, reply) => {
    requests++;
    reply.header("x-request-id", `r${requests}`);
    // the gateway serves programs, never browsers: a request with an Origin came from a web page, and a request naming
    // another host is a page that rebound its domain to this machine
    if (req.headers.origin !== undefined) {
      return reply
        .code(403)
        .send(errorEnvelope("FORBIDDEN", "requests from web pages are refused", chainId, `r${requests}`));
    }
    if (!(options.allowedHosts ?? LOOPBACK).includes(hostOf(req.headers.host))) {
      return reply.code(403).send(errorEnvelope("FORBIDDEN", "this host name is not served", chainId, `r${requests}`));
    }
    if (options.token === undefined || req.url === "/v1/health") return;
    const presented = req.headers.authorization ?? "";
    if (options.relayToken !== undefined && sameSecret(presented, `Bearer ${options.relayToken}`)) {
      if (!relayMayCall(req.method, req.url)) {
        return reply
          .code(403)
          .send(
            errorEnvelope("FORBIDDEN", "the relay token opens only the owner-signed relay", chainId, `r${requests}`),
          );
      }
      markRelay(req);
      return;
    }
    if (!sameSecret(presented, `Bearer ${options.token}`)) {
      return reply.code(401).send(errorEnvelope("UNAUTHORIZED", "a bearer token is required", chainId, `r${requests}`));
    }
  });
  app.setErrorHandler((error: unknown, _req, reply) => {
    const id = String(reply.getHeader("x-request-id") ?? "");
    const message = error instanceof Error ? error.message : String(error);
    const validation = (error as { validation?: unknown }).validation !== undefined;
    const details = (error as { details?: Record<string, unknown> }).details;
    const env = validation
      ? errorEnvelope("INVALID_PARAMS", message, chainId, id)
      : errorEnvelope(null, message, chainId, id, details);
    return reply.code(statusOf(env.error.code)).send(env);
  });

  const pinAt = async (tag: string | undefined) =>
    tag === undefined || tag === "latest"
      ? gw.client.head()
      : gw.client.block(tag === "safe" || tag === "finalized" ? tag : BigInt(tag));
  const requireReady = () => {
    if (gw.ready()?.ready !== true)
      throw Object.assign(new Error("NOT_READY: startup verification has not passed"), {});
  };

  app.get("/v1/health", async () => ({ ok: true, chainId }));

  app.get("/v1/ready", async (_req, reply) => {
    const r = gw.ready();
    reply.code(r?.ready === true ? 200 : 503);
    return toJson({
      chainId,
      ready: r?.ready === true,
      checks: r?.checks ?? [],
      at: r?.at ?? null,
      blockTimeMs: r?.blockTimeMs ?? null,
    });
  });

  app.get("/v1/chain/status", async () => {
    const [head, safe, finalized] = await Promise.all([
      gw.client.head(),
      gw.client.block("safe"),
      gw.client.block("finalized"),
    ]);
    return toJson({
      chainId,
      head,
      safe,
      finalized,
      blockTimeMs: gw.ready()?.blockTimeMs ?? null,
      pools: gw.pools().length,
    });
  });

  app.get("/v1/chain/gas", async () => toJson({ chainId, ...(await readGas(gw.client)) }));

  app.get(
    "/v1/tokens/:address",
    { schema: { params: Type.Object({ address: AddressString }, { additionalProperties: false }) } },
    async (req) => {
      const info = await gw.token(addr(req.params.address));
      return toJson({ chainId, token: { ...info, source: "chain" } });
    },
  );

  app.post(
    "/v1/balances",
    {
      schema: {
        body: Type.Object(
          {
            owner: AddressString,
            tokens: Type.Array(AddressString, { minItems: 1, maxItems: 50 }),
            blockTag: BlockTag,
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const pin = await pinAt(req.body.blockTag);
      const tokens = req.body.tokens.map(addr);
      const raw = await readBalances(gw.client, pin, addr(req.body.owner), tokens);
      return toJson({ chainId, block: pin, balances: tokens.map((token, i) => ({ token, raw: raw[i] })) });
    },
  );

  app.post(
    "/v1/allowances",
    {
      schema: {
        body: Type.Object(
          {
            owner: AddressString,
            spender: AddressString,
            tokens: Type.Array(AddressString, { minItems: 1, maxItems: 50 }),
            blockTag: BlockTag,
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const pin = await pinAt(req.body.blockTag);
      const tokens = req.body.tokens.map(addr);
      const raw = await readAllowances(gw.client, pin, addr(req.body.owner), addr(req.body.spender), tokens);
      return toJson({ chainId, block: pin, allowances: tokens.map((token, i) => ({ token, raw: raw[i] })) });
    },
  );

  app.get("/v1/pools", async () => {
    requireReady();
    const pin = await gw.client.head();
    const pools = await readPools(gw.client, pin, gw.pools());
    return toJson({ chainId, block: pin, scannedTo: gw.poolIndex()?.scannedTo ?? null, pools });
  });

  app.get(
    "/v1/pools/:address",
    {
      schema: {
        params: Type.Object({ address: AddressString }, { additionalProperties: false }),
        querystring: Type.Object({ blockTag: BlockTag }, { additionalProperties: false }),
      },
    },
    async (req) => {
      requireReady();
      const pool = knownPool(gw, req.params.address);
      const pin = await pinAt(req.query.blockTag);
      const [state] = await readPools(gw.client, pin, [pool]);
      return toJson({ chainId, block: pin, pool: state });
    },
  );

  // PRD P11: the asset of a listed pool, bought, passed on and sold on a fork of the chain (src/sim/tokenSafety.ts)
  app.get(
    "/v1/pools/:address/safety",
    { schema: { params: Type.Object({ address: AddressString }, { additionalProperties: false }) } },
    async (req) => {
      requireReady();
      const pool = knownPool(gw, req.params.address);
      const { safety, cached } = await gw.safety().get(pool);
      return toJson({ chainId, cached, safety });
    },
  );

  app.get(
    "/v1/pools/:address/twap",
    {
      schema: {
        params: Type.Object({ address: AddressString }, { additionalProperties: false }),
        querystring: Type.Object(
          { windowSec: SecondsString, endSecondsAgo: Type.Optional(SecondsString), blockTag: BlockTag },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const pool = knownPool(gw, req.params.address);
      const pin = await pinAt(req.query.blockTag);
      const window = seconds(req.query.windowSec, 1);
      const end = req.query.endSecondsAgo === undefined ? 0 : seconds(req.query.endSecondsAgo, 0);
      const twap = await readTwap(gw.client, pin, pool, window, end);
      if (!twap.ok) throw new Error(`TWAP_UNAVAILABLE: ${twap.detail}`);
      return toJson({ chainId, block: pin, pool, twap });
    },
  );

  app.get(
    "/v1/pools/:address/depth",
    {
      schema: {
        params: Type.Object({ address: AddressString }, { additionalProperties: false }),
        querystring: Type.Object(
          { wordsEachSide: Type.Optional(Type.String({ pattern: "^[0-8]$" })), blockTag: BlockTag },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const pool = knownPool(gw, req.params.address);
      const pin = await pinAt(req.query.blockTag);
      const [state] = await readPools(gw.client, pin, [pool]);
      if (state === undefined) throw new Error(`POOL_NOT_VERIFIED: ${pool}`);
      const ticks = await readDepth(
        gw.client,
        pin,
        pool,
        state.tick,
        state.tickSpacing,
        req.query.wordsEachSide === undefined ? 2 : Number(req.query.wordsEachSide),
      );
      return toJson({
        chainId,
        block: pin,
        pool,
        tick: state.tick,
        liquidity: state.liquidity,
        ticks,
        ranges: liquidityRanges(ticks, state.tick, state.liquidity),
      });
    },
  );

  app.get(
    "/v1/snapshot",
    {
      schema: {
        querystring: Type.Object(
          { owner: Type.Optional(AddressString), twapWindowSec: Type.Optional(SecondsString) },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const pin = await gw.client.head();
      const configured = gw.net.pools.map((p) => p.address);
      const pools = await readPools(gw.client, pin, configured);
      const window = req.query.twapWindowSec === undefined ? 300 : seconds(req.query.twapWindowSec, 1);
      const twaps = await Promise.all(configured.map((p) => readTwap(gw.client, pin, p, window)));
      const tokens = Object.values(gw.net.tokens).map((t) => t.address);
      const owner = req.query.owner === undefined ? null : addr(req.query.owner);
      const balances = owner === null ? null : await readBalances(gw.client, pin, owner, tokens);
      return toJson({
        chainId,
        block: pin,
        pools: pools.map((p, i) => ({ ...p, twap: twaps[i] })),
        owner,
        balances: balances === null ? null : tokens.map((token, i) => ({ token, raw: balances[i] })),
      });
    },
  );

  app.post(
    "/v1/quote",
    {
      schema: {
        body: Type.Object(
          {
            tokenIn: AddressString,
            tokenOut: AddressString,
            tradeType: Type.Union([Type.Literal("EXACT_INPUT"), Type.Literal("EXACT_OUTPUT")]),
            amount: UintString,
            maxHops: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
            slippageBps: Type.Optional(Type.Integer({ minimum: 0, maximum: 9_999 })),
            mode: Type.Optional(Type.Union([Type.Literal("direct"), Type.Literal("both")])),
            onlyPools: Type.Optional(Type.Array(AddressString, { minItems: 1, maxItems: 16 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req) => {
      requireReady();
      const b = req.body;
      const q = await quote(gw.quoteDeps(), {
        tokenIn: addr(b.tokenIn),
        tokenOut: addr(b.tokenOut),
        tradeType: b.tradeType,
        amount: amountOf(b.amount),
        maxHops: b.maxHops ?? 1,
        slippageBps: b.slippageBps ?? 50,
        mode: b.mode ?? "direct",
        ...(b.onlyPools === undefined ? {} : { onlyPools: b.onlyPools.map(addr) }),
      });
      return toJson({ chainId, ...q });
    },
  );

  registerIntentRoutes(app, () => gw.engine(), chainId);
  // the owner's signed rules, which the agent's engine carries out (HUMAN 14)
  registerRuleRoutes(app, () => gw.engine());
  // the keeper's own engine: its own key, journal and calls (calls.ts KEEPER_KINDS)
  registerIntentRoutes(app, () => gw.keeperEngine(), chainId, "/v1/keeper");
  return app;
}

/** Only pools the factory confirmed (configured or discovered) are read. */
function knownPool(gw: Gateway, value: string): Address {
  const a = addr(value);
  if (!gw.pools().some((p) => p === a)) throw new Error(`POOL_NOT_VERIFIED: ${a} is not a pool the factory created`);
  return a;
}
