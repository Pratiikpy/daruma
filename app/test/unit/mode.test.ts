// Paper or live (F1, Q1): read from the node's own name, and carried by every API answer.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { modeOf } from "../../src/lib/mode";

vi.mock("server-only", () => ({}));

describe("the mode is the node's own word", () => {
  it("is paper on the local forks paper mode runs on, and live on anything else", () => {
    expect(modeOf("anvil/v1.4.3")).toBe("paper");
    expect(modeOf("Anvil/v0.2.0")).toBe("paper");
    expect(modeOf("HardhatNetwork/2.22.0/ethereumjs-vm/4.0.0")).toBe("paper");
    expect(modeOf("Geth/v1.14.0-stable/linux-amd64/go1.22")).toBe("live");
    expect(modeOf("op-geth/v1.101411.0")).toBe("live");
    expect(modeOf("")).toBe("live");
    expect(modeOf(null)).toBe("live");
    // a live node whose name merely contains the word is not a fork
    expect(modeOf("Geth/anvil-compatible")).toBe("live");
  });
});

describe("every API answer carries the mode", () => {
  // each test imports the modules afresh (they hold the node's mode), so the first import's transform is paid here,
  // once, instead of inside whichever test runs first
  beforeAll(async () => {
    await import("../../src/server/nodeMode");
    await import("../../src/server/mode");
    vi.resetModules();
  }, 60_000);

  afterEach(() => {
    delete (globalThis as { __darumaLive?: unknown }).__darumaLive;
    vi.resetModules();
  });

  async function label(res: Response, read: string | null, opts?: { body?: boolean }) {
    const client = {
      request: async () => {
        if (read === null) throw new Error("no answer");
        return read;
      },
    };
    (globalThis as { __darumaLive?: unknown }).__darumaLive = { client };
    const { readMode } = await import("../../src/server/nodeMode");
    await readMode(client as never);
    const { labelled } = await import("../../src/server/mode");
    return labelled(res, opts);
  }

  const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });

  it("adds the header and a mode field to a JSON object", async () => {
    const r = await label(json({ answer: 1 }), "anvil/v1.4.3");
    expect(r.headers.get("x-daruma-mode")).toBe("paper");
    expect(await r.json()).toEqual({ mode: "paper", answer: 1 });
  });

  it("keeps the status and leaves a body it must not edit exactly as sent", async () => {
    const rpc = '{"jsonrpc":"2.0","id":1,"result":"0x1"}';
    const r = await label(
      new Response(rpc, { status: 202, headers: { "content-type": "application/json" } }),
      "Geth/v1",
      { body: false },
    );
    expect(r.status).toBe(202);
    expect(r.headers.get("x-daruma-mode")).toBe("live");
    expect(await r.text()).toBe(rpc);
    const stream = await label(
      new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } }),
      "anvil/1",
    );
    expect(stream.headers.get("x-daruma-mode")).toBe("paper");
    expect(await stream.text()).toBe("data: x\n\n");
  });

  it("says unread, without asking the node, before any card has been read", async () => {
    (globalThis as { __darumaLive?: unknown }).__darumaLive = { client: { request: vi.fn() } };
    const { labelled } = await import("../../src/server/mode");
    const r = await labelled(json({ error: { code: "UNAUTHORISED" } }));
    expect(r.headers.get("x-daruma-mode")).toBe("unread");
    expect(await r.json()).toEqual({ mode: "unread", error: { code: "UNAUTHORISED" } });
  });

  it("reads the mode from the live card, which every route bundle shares", async () => {
    (globalThis as { __darumaLive?: unknown }).__darumaLive = { client: { request: vi.fn() }, card: { mode: "paper" } };
    const { labelled } = await import("../../src/server/mode");
    const r = await labelled(json({ ok: true }));
    expect(r.headers.get("x-daruma-mode")).toBe("paper");
  });

  it("never takes a node that did not answer for live, and asks again next time", async () => {
    let answers = 0;
    const client = {
      request: async () => {
        answers += 1;
        if (answers === 1) throw new Error("timed out");
        return "anvil/v1.10.1";
      },
    };
    (globalThis as { __darumaLive?: unknown }).__darumaLive = { client };
    const { readMode } = await import("../../src/server/nodeMode");
    await expect(readMode(client as never)).rejects.toThrow("the node did not say what it is");
    const { labelled } = await import("../../src/server/mode");
    expect((await labelled(json({}))).headers.get("x-daruma-mode")).toBe("unread");
    await expect(readMode(client as never)).resolves.toBe("paper");
    expect(answers).toBe(2);
  });
});
