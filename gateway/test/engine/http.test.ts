// The intent routes, served by the real gateway with its engine on, against a local fork with the real contracts:
// an idempotent submit, the intent read back to finality, a cancel that retires the nonce, the event stream resumed
// from a sequence number, and refusals of malformed or unauthorised requests.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../../src/http/server.js";
import { Gateway } from "../../src/service.js";
import { ACCOUNTS, approvalId, Chain, tempJournalPath } from "./harness.js";

let chain: Chain;
let gw: Gateway;
let app: FastifyInstance;
const TOKEN = "k".repeat(40);
const auth = { authorization: `Bearer ${TOKEN}` };

beforeAll(async () => {
  chain = await Chain.start(18604);
  gw = new Gateway(
    chain.net,
    {
      indexPath: join(mkdtempSync(join(tmpdir(), "daruma-gw-")), "pools.json"),
      withSor: false,
      discoverOnStart: false,
      engine: {
        signer: ACCOUNTS.agent,
        wiring: { vault: chain.vault, book: chain.book },
        journalPath: tempJournalPath(),
        owner: "http-test",
      },
    },
    chain.client(),
  );
  const r = await gw.start();
  if (!r.ready) throw new Error(JSON.stringify(r.checks));
  app = buildServer(gw, { token: TOKEN });
}, 900_000);

afterAll(async () => {
  await app?.close();
  gw?.stop();
  chain?.stop();
});

async function waitFor(id: string, states: string[], mine = true): Promise<string> {
  for (let n = 0; n < 60; n++) {
    const res = await app.inject({ url: `/v1/intents/${id}`, headers: auth });
    const state = res.json().intent.state as string;
    if (states.includes(state)) return state;
    if (mine) await chain.mine(5);
    await new Promise((r) => setTimeout(r, 1_000));
  }
  const events =
    gw
      .engine()
      ?.journal.eventsSince(0)
      .slice(-4)
      .map((e) => `${e.type} ${e.payload.slice(0, 300)}`) ?? [];
  process.stdout.write(["TIMEOUT EVENTS", ...events, ""].join("\n"));
  return "timeout";
}

const heartbeat = (label: string) => ({
  approvalId: approvalId(label),
  terms: { kind: "heartbeat" },
  feeCeilingWei: (10n ** 18n).toString(),
  deadlineUnix: 4_000_000_000,
});

describe("intents over HTTP", () => {
  it("submits once, returns the same intent again, and follows it to FINAL", async () => {
    const body = heartbeat("http-hb");
    const first = await app.inject({
      method: "POST",
      url: "/v1/intents",
      headers: { ...auth, "idempotency-key": body.approvalId },
      payload: body,
    });
    expect(first.statusCode).toBe(202);
    const again = await app.inject({
      method: "POST",
      url: "/v1/intents",
      headers: { ...auth, "idempotency-key": body.approvalId },
      payload: body,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().intentId).toBe(first.json().intentId);
    const other = await app.inject({
      method: "POST",
      url: "/v1/intents",
      headers: { ...auth, "idempotency-key": body.approvalId },
      payload: { ...body, feeCeilingWei: "1" },
    });
    expect(other.statusCode).toBe(409);
    expect(other.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await waitFor(first.json().intentId, ["FINAL"])).toBe("FINAL");
    const read = await app.inject({ url: `/v1/intents/${first.json().intentId}`, headers: auth });
    const j = read.json();
    expect(j.attempts).toHaveLength(1);
    expect(j.attempts[0].raw_tx).toBeUndefined();
    expect(j.transitions.map((t: { to_state: string }) => t.to_state)).toContain("INCLUDED");
  }, 300_000);

  it("a cancel before inclusion retires the nonce with a self-transfer", async () => {
    await chain.automine(false);
    try {
      const body = heartbeat("http-cancel");
      const res = await app.inject({
        method: "POST",
        url: "/v1/intents",
        headers: { ...auth, "idempotency-key": body.approvalId },
        payload: body,
      });
      const id = res.json().intentId as string;
      expect(await waitFor(id, ["BROADCAST", "PENDING"], false)).not.toBe("timeout");
      const sent = (await app.inject({ url: `/v1/intents/${id}`, headers: auth })).json().attempts[0].tx_hash as string;
      await chain.rpc("anvil_dropTransaction", [sent]);
      const cancel = await app.inject({ method: "POST", url: `/v1/intents/${id}/cancel`, headers: auth });
      expect(cancel.statusCode).toBe(202);
      await chain.automine(true);
      expect(await waitFor(id, ["CANCELLED", "INCLUDED", "SAFE", "FINAL"])).toBe("CANCELLED");
    } finally {
      await chain.automine(true);
    }
  }, 300_000);

  it("halts and clears over HTTP (PRD P9), only with the token, and the halt shows on every read", async () => {
    const denied = await app.inject({ method: "POST", url: "/v1/halt", payload: { reason: "x" } });
    expect(denied.statusCode).toBe(401);
    const halt = await app.inject({
      method: "POST",
      url: "/v1/halt",
      headers: auth,
      payload: { reason: "owner pressed Halt" },
    });
    expect(halt.statusCode).toBe(200);
    expect(halt.json().halted).toBe("OPERATOR: owner pressed Halt");
    const list = await app.inject({ url: "/v1/intents", headers: auth });
    expect(list.json().halted).toBe("OPERATOR: owner pressed Halt");
    const swapWhileHalted = await app.inject({
      method: "POST",
      url: "/v1/intents",
      headers: { ...auth, "idempotency-key": approvalId("halted-checkpoint") },
      payload: {
        approvalId: approvalId("halted-checkpoint"),
        terms: { kind: "checkpoint" },
        feeCeilingWei: "1000",
        deadlineUnix: 4_000_000_000,
      },
    });
    expect(swapWhileHalted.statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(swapWhileHalted.json())).toContain("HALTED");
    const clear = await app.inject({ method: "POST", url: "/v1/halt/clear", headers: auth, payload: { by: "owner" } });
    expect(clear.json().halted).toBeNull();
  });

  it("refuses to clear a halt for a suspected key compromise over the API; only the machine's own command does", async () => {
    const engine = gw.engine();
    if (!engine) throw new Error("no engine");
    engine.halt("CONFLICT: nonce 7 of the agent was spent by a foreign transaction");
    const refused = await app.inject({ method: "POST", url: "/v1/halt/clear", headers: auth, payload: { by: "x" } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("FORBIDDEN");
    expect(engine.halted()).toContain("CONFLICT");
    // the operator on the gateway's machine: the journal's flag cleared and the clearing recorded
    engine.journal.event("halt.cleared", { by: "operator", was: engine.halted() ?? null, where: "on the machine" });
    engine.journal.clearFlag("halted");
    expect(engine.halted()).toBeUndefined();
  });

  it("streams every transition, resumable from a sequence number", async () => {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const res = await fetch(`${address}/v1/events`, { headers: { ...auth, "last-event-id": "0" } });
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    const { value } = await reader.read();
    await reader.cancel();
    const text = new TextDecoder().decode(value);
    expect(text).toMatch(/^id: \d+\nevent: intent\.state\ndata: \{/m);
  });

  it("refuses bad requests with the envelope", async () => {
    const body = heartbeat("http-bad");
    const noKey = await app.inject({ method: "POST", url: "/v1/intents", headers: auth, payload: body });
    expect(noKey.statusCode).toBe(400);
    const badTerms = await app.inject({
      method: "POST",
      url: "/v1/intents",
      headers: { ...auth, "idempotency-key": body.approvalId },
      payload: { ...body, terms: { kind: "withdraw" } },
    });
    expect(badTerms.statusCode).toBe(400);
    expect(badTerms.json().error.code).toBe("INVALID_PARAMS");
    const unknown = await app.inject({ url: `/v1/intents/0x${"00".repeat(32)}`, headers: auth });
    expect(unknown.statusCode).toBe(404);
    const noAuth = await app.inject({ url: "/v1/intents" });
    expect(noAuth.statusCode).toBe(401);
  });

  it("refuses web pages and other host names, so a page cannot reach the agent's key (F5)", async () => {
    const fromPage = await app.inject({ url: "/v1/health", headers: { ...auth, origin: "https://evil.example" } });
    expect(fromPage.statusCode).toBe(403);
    expect(fromPage.json().error.code).toBe("FORBIDDEN");
    const rebound = await app.inject({ url: "/v1/health", headers: { ...auth, host: "evil.example:15888" } });
    expect(rebound.statusCode).toBe(403);
    const local = await app.inject({ url: "/v1/health", headers: { host: "127.0.0.1:15888" } });
    expect(local.statusCode).toBe(200);
  });
});
