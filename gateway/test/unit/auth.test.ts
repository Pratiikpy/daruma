// PRD C11 on the gateway: every route but the health check needs the bearer token, a request from a web page (it carries
// an Origin) is refused whatever it holds, and so is one naming another host. The routes are read from the server
// itself, so a route added later is covered without editing this test.
import { describe, expect, it } from "vitest";
import { buildServer } from "../../src/http/server.js";
import type { Gateway } from "../../src/service.js";

const TOKEN = "t".repeat(48);
// the routes are refused before any handler runs, so the gateway itself is never touched
const app = buildServer({ net: { chainId: 133 } } as unknown as Gateway, { token: TOKEN });

/** Every method and path the server serves, from Fastify's own route tree. */
async function routes(): Promise<Array<{ method: string; url: string }>> {
  await app.ready();
  const out: Array<{ method: string; url: string }> = [];
  const tree = app.printRoutes({ commonPrefix: false });
  // the tree nests children under their parent by indentation, four characters a level: rebuild each full path
  const stack: string[] = [];
  for (const line of tree.split(/\r?\n/)) {
    const m = /^([│ ]*)[├└]── (\/\S*) \(([A-Z, ]+)\)/.exec(line);
    if (m === null || m[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
    const depth = m[1].length / 4;
    stack.length = depth;
    const full = (stack[depth - 1] ?? "") + m[2];
    stack[depth] = full;
    for (const method of m[3].split(",").map((x) => x.trim())) {
      if (method === "HEAD") continue;
      // fill path parameters with a well-formed value so the request reaches the auth check as a real one would
      const url = full.replace(/:address/g, `0x${"1".repeat(40)}`).replace(/:[a-zA-Z]+/g, `0x${"2".repeat(64)}`);
      out.push({ method, url });
    }
  }
  return out;
}

describe("the gateway refuses every caller without the token (C11)", () => {
  it("finds the routes that change things among those it serves", async () => {
    const all = await routes();
    const changing = all.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.url.replace(/0x2+/g, ":id")}`);
    // the engine's and the keeper's intents, cancels and halts are all here
    for (const want of [
      "POST /v1/intents",
      "POST /v1/halt",
      "POST /v1/halt/clear",
      "POST /v1/keeper/intents",
      "POST /v1/keeper/halt",
    ]) {
      expect(changing).toContain(want);
    }
  });

  it("answers 401 without the token, and with a wrong one, on every route but health", async () => {
    const all = await routes();
    // every route was found, the nested ones included, so none is skipped by a parsing slip
    expect(all.length).toBeGreaterThanOrEqual(24);
    for (const r of all) {
      // a route that is not there would also answer 401 (the check runs first): prove each one is served
      expect(
        app.hasRoute({
          method: r.method as "GET",
          url: r.url
            .replace(/0x1{40}/g, ":address")
            .replace(/0x2{64}/g, r.url.includes("/intents/") ? ":id" : ":address"),
        }),
        `${r.method} ${r.url}`,
      ).toBe(true);
      if (r.url === "/v1/health") continue;
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }]) {
        const res = await app.inject({
          method: r.method as "GET",
          url: r.url,
          headers,
          payload: r.method === "GET" ? undefined : {},
        });
        expect(res.statusCode, `${r.method} ${r.url} ${JSON.stringify(headers)}`).toBe(401);
        expect(res.json().error.code).toBe("UNAUTHORIZED");
      }
    }
  });

  it("refuses a web page (an Origin) and a rebound host name even with the token", async () => {
    for (const r of await routes()) {
      const auth = { authorization: `Bearer ${TOKEN}` };
      const page = await app.inject({
        method: r.method as "GET",
        url: r.url,
        headers: { ...auth, origin: "https://evil.example" },
      });
      expect(page.statusCode, `${r.method} ${r.url} from a page`).toBe(403);
      const rebound = await app.inject({
        method: r.method as "GET",
        url: r.url,
        headers: { ...auth, host: "evil.example:15888" },
      });
      expect(rebound.statusCode, `${r.method} ${r.url} rebound`).toBe(403);
    }
  });

  it("with no token there is no engine, so no route can change anything", async () => {
    // main.ts refuses to start an engine without a token; without one, every changing route reaches no key
    const open = buildServer(
      { net: { chainId: 133 }, engine: () => null, keeperEngine: () => null } as unknown as Gateway,
      {},
    );
    for (const url of ["/v1/intents", "/v1/halt", "/v1/halt/clear", "/v1/keeper/intents", "/v1/keeper/halt"]) {
      const res = await open.inject({ method: "POST", url, payload: { reason: "x" } });
      expect(res.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(res.json().error.code, url).toMatch(/NOT_READY|INVALID_PARAMS/);
    }
  });

  it("the relay token opens only the owner-signed relay and its reads; every other route is refused", async () => {
    const RELAY = "r".repeat(48);
    const scoped = buildServer(
      { net: { chainId: 133 }, engine: () => null, keeperEngine: () => null } as unknown as Gateway,
      { token: TOKEN, relayToken: RELAY },
    );
    await scoped.ready();
    const auth = { authorization: `Bearer ${RELAY}` };
    // the owner's signed rules too (HUMAN 14): the rule route checks the owner's signature itself before keeping one
    const open = [
      "POST /v1/keeper/intents",
      `GET /v1/keeper/intents/0x${"2".repeat(64)}`,
      "GET /v1/intents",
      "POST /v1/rules",
      "GET /v1/rules",
    ];
    for (const r of await routes()) {
      const key = `${r.method} ${r.url}`;
      const res = await scoped.inject({
        method: r.method as "GET",
        url: r.url,
        headers: auth,
        payload: r.method === "GET" ? undefined : {},
      });
      if (r.url === "/v1/health") continue;
      if (open.includes(key)) expect(res.statusCode, key).not.toBe(403);
      else {
        expect(res.statusCode, key).toBe(403);
        expect(res.json().error.code, key).toBe("FORBIDDEN");
      }
    }
    // through the open door, any kind but an owner-signed mandate is refused
    const halt = await scoped.inject({
      method: "POST",
      url: "/v1/keeper/halt",
      headers: auth,
      payload: { reason: "x" },
    });
    expect(halt.statusCode).toBe(403);
    const other = await scoped.inject({
      method: "POST",
      url: "/v1/keeper/intents",
      headers: { ...auth, "idempotency-key": `0x${"3".repeat(64)}` },
      payload: {
        approvalId: `0x${"3".repeat(64)}`,
        terms: { kind: "checkpoint" },
        feeCeilingWei: "1000",
        deadlineUnix: 4_000_000_000,
      },
    });
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe("FORBIDDEN");
  });

  it("the relay token reads what each intent is and where it stands, never its terms (F7 security review)", async () => {
    const RELAY = "r".repeat(48);
    const row = {
      intent_id: `0x${"4".repeat(64)}`,
      kind: "swap",
      state: "SENT",
      created_at: 1,
      updated_at: 2,
      terms: { kind: "swap", amountIn: "20000000", minOut: "1" },
    };
    const engine = { journal: { intents: () => [row] }, halted: () => null };
    const scoped = buildServer(
      { net: { chainId: 133 }, engine: () => engine, keeperEngine: () => null } as unknown as Gateway,
      { token: TOKEN, relayToken: RELAY },
    );
    await scoped.ready();
    const asRelay = await scoped.inject({
      method: "GET",
      url: "/v1/intents",
      headers: { authorization: `Bearer ${RELAY}` },
    });
    expect(asRelay.statusCode).toBe(200);
    expect(asRelay.json().intents).toEqual([
      { intent_id: row.intent_id, kind: "swap", state: "SENT", created_at: 1, updated_at: 2 },
    ]);
    const asOperator = await scoped.inject({
      method: "GET",
      url: "/v1/intents",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(asOperator.json().intents[0].terms.amountIn).toBe("20000000");
  });
});
