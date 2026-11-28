// The HTTP routes, served by the real server against the live chain, answer with the values the reads and quotes
// give and the shapes the contract promises: decimal strings, blocks, the error envelope, refused unknown fields.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { TESTNET } from "../../src/config/networks.js";
import { buildServer } from "../../src/http/server.js";
import { Gateway } from "../../src/service.js";
import { rawCall } from "./helpers.js";
import { v3PoolAbi } from "../../src/chain/abis.js";

let app: FastifyInstance;
let gw: Gateway;
const TOKEN = "t".repeat(40);

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "daruma-gw-"));
  // verification only: the full log scan is covered by the discovery test
  gw = new Gateway(TESTNET, { indexPath: join(dir, "pools.json"), withSor: true, discoverOnStart: false });
  await gw.start();
  app = buildServer(gw, { token: TOKEN });
}, 300_000);

afterAll(async () => {
  await app.close();
});

const auth = { authorization: `Bearer ${TOKEN}` };
const pool = TESTNET.pools[0]?.address ?? "0x";
const usdt = TESTNET.tokens.USDT?.address ?? "0x";
const whsk = TESTNET.tokens.WHSK?.address ?? "0x";

describe("HTTP on testnet", () => {
  it("health answers without a token; everything else needs it", async () => {
    expect((await app.inject({ url: "/v1/health" })).statusCode).toBe(200);
    const denied = await app.inject({ url: "/v1/ready" });
    expect(denied.statusCode).toBe(401);
    expect(denied.json().error.code).toBe("UNAUTHORIZED");
  });

  it("ready reports every startup check by name", async () => {
    const res = await app.inject({ url: "/v1/ready", headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ready).toBe(true);
    expect(body.checks.map((c: { name: string }) => c.name)).toEqual([
      "chain id",
      "code at every contract",
      "router and quoter wiring",
      "pools from the factory",
      "token decimals",
      "safe and finalized tags",
      "block time",
    ]);
  });

  it("a pool read equals a direct eth_call at the block it reports, every amount a string", async () => {
    const res = await app.inject({ url: `/v1/pools/${pool.toLowerCase()}`, headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.block.number).toBe("string");
    expect(typeof body.pool.liquidity).toBe("string");
    const block = BigInt(body.block.number);
    const slot0 = (await rawCall(TESTNET.rpcUrl, block, pool, v3PoolAbi, "slot0")) as readonly unknown[];
    expect(body.pool.sqrtPriceX96).toBe(String(slot0[0]));
    expect(body.pool.liquidity).toBe(String(await rawCall(TESTNET.rpcUrl, block, pool, v3PoolAbi, "liquidity")));
  });

  it("a TWAP, depth, gas, status and snapshot answer with blocks", async () => {
    for (const url of [
      `/v1/pools/${pool}/twap?windowSec=300`,
      `/v1/pools/${pool}/depth?wordsEachSide=1`,
      "/v1/chain/gas",
      "/v1/chain/status",
      "/v1/snapshot",
      `/v1/tokens/${usdt}`,
    ]) {
      const res = await app.inject({ url, headers: auth });
      expect(res.statusCode, url).toBe(200);
      expect(res.json().chainId).toBe(133);
    }
  });

  it("a quote answers with the quoter's amount and the router's agreement", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/quote",
      headers: auth,
      payload: {
        tokenIn: usdt,
        tokenOut: whsk,
        tradeType: "EXACT_INPUT",
        amount: "10000000000000000000",
        mode: "both",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.quoteId).toMatch(/^q_[0-9a-f]{24}$/);
    expect(BigInt(body.best.amountOut)).toBeGreaterThan(0n);
    expect(body.crossCheck.agreed).toBe(true);
  }, 120_000);

  it("a quote held to one pool uses only that pool", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/quote",
      headers: auth,
      payload: {
        tokenIn: usdt,
        tokenOut: whsk,
        tradeType: "EXACT_INPUT",
        amount: "10000000000000000000",
        onlyPools: [pool],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().best.route.pools.map((p: { pool: string }) => p.pool)).toEqual([pool]);
    const unknown = await app.inject({
      method: "POST",
      url: "/v1/quote",
      headers: auth,
      payload: {
        tokenIn: usdt,
        tokenOut: whsk,
        tradeType: "EXACT_INPUT",
        amount: "1000",
        onlyPools: ["0x000000000000000000000000000000000000dEaD"],
      },
    });
    expect(unknown.statusCode).toBe(400);
  });

  it("refuses unknown fields, bad addresses, unlisted pools, with the envelope", async () => {
    const extra = await app.inject({
      method: "POST",
      url: "/v1/quote",
      headers: auth,
      payload: { tokenIn: usdt, tokenOut: whsk, tradeType: "EXACT_INPUT", amount: "1", surprise: true },
    });
    expect(extra.statusCode).toBe(400);
    expect(extra.json().error.code).toBe("INVALID_PARAMS");
    const bad = await app.inject({ url: "/v1/tokens/0x1234", headers: auth });
    expect(bad.statusCode).toBe(400);
    const unlisted = await app.inject({ url: "/v1/pools/0x000000000000000000000000000000000000dEaD", headers: auth });
    expect(unlisted.statusCode).toBe(400);
    expect(unlisted.json().error.code).toBe("POOL_NOT_VERIFIED");
    const negative = await app.inject({
      method: "POST",
      url: "/v1/quote",
      headers: auth,
      payload: { tokenIn: usdt, tokenOut: whsk, tradeType: "EXACT_INPUT", amount: "-5" },
    });
    expect(negative.statusCode).toBe(400);
    for (const amount of ["0", (1n << 256n).toString()]) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/quote",
        headers: auth,
        payload: { tokenIn: usdt, tokenOut: whsk, tradeType: "EXACT_INPUT", amount },
      });
      expect(res.statusCode, amount).toBe(400);
      expect(res.json().error.code).toBe("INVALID_PARAMS");
    }
    const wrongToken = await app.inject({ url: "/v1/ready", headers: { authorization: `Bearer ${"x".repeat(40)}` } });
    expect(wrongToken.statusCode).toBe(401);
  });
});
