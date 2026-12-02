// A host with no disk the agent writes to copies the agent's public files from the origin and reads them from the copy:
// new and grown day files are fetched, unchanged ones are not, a failure keeps what was copied and says so, and
// without an origin nothing is touched.
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MIRROR_DIR, mirrorStatus, originUrl, pointAtMirror, refreshMirror } from "../../src/server/mirror";

let server: Server;
let base = "";
const served: Record<string, string> = {};
const hits: string[] = [];
let down = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? "";
    hits.push(url);
    if (down) {
      res.writeHead(503).end();
      return;
    }
    if (url === "/files/record") {
      const files = Object.keys(served)
        .filter((k) => k.endsWith(".jsonl"))
        .map((name) => ({ name, size: Buffer.byteLength(served[name] ?? "") }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ files }));
      return;
    }
    const name = url.split("/").pop() ?? "";
    if (url.startsWith("/files/") && served[name] !== undefined) {
      res.writeHead(200).end(served[name]);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  rmSync(MIRROR_DIR, { recursive: true, force: true });
});

afterAll(() => {
  server.close();
  rmSync(MIRROR_DIR, { recursive: true, force: true });
});

describe("the origin's files copied to this host", () => {
  const env = () => ({ DARUMA_ORIGIN_URL: `${base}/` });

  it("does nothing, and points nowhere, without an origin", async () => {
    expect(originUrl({})).toBeNull();
    const e: Record<string, string | undefined> = {};
    expect(pointAtMirror(e)).toBe(false);
    expect(e.DARUMA_RECORD_DIR).toBeUndefined();
    const before = hits.length;
    await refreshMirror({});
    expect(hits.length).toBe(before);
  });

  it("points the readers at the copy, leaving a folder already named alone", () => {
    const e: Record<string, string | undefined> = { ...env(), DARUMA_EVIDENCE_DIR: "/mine" };
    expect(pointAtMirror(e)).toBe(true);
    expect(e.DARUMA_RECORD_DIR).toBe(join(MIRROR_DIR, "record"));
    expect(e.DARUMA_EVIDENCE_DIR).toBe("/mine");
    expect(e.DARUMA_DEPLOYMENTS_DIR).toBe(join(MIRROR_DIR, "deployments"));
  });

  it("fetches new day files, the evidence and the manifests, and only what changed on the next pass", async () => {
    served["2026-12-01.jsonl"] = '{"seq":0}\n';
    served["2026-12-02.jsonl"] = '{"seq":1}\n';
    served["twin.json"] = '{"rows":[]}';
    served["133.json"] = '{"chainId":133}';
    await refreshMirror(env());
    expect(mirrorStatus().error).toBeNull();
    expect(readFileSync(join(MIRROR_DIR, "record", "2026-12-02.jsonl"), "utf8")).toBe('{"seq":1}\n');
    expect(readFileSync(join(MIRROR_DIR, "evidence", "view", "twin.json"), "utf8")).toBe('{"rows":[]}');
    expect(readFileSync(join(MIRROR_DIR, "deployments", "133.json"), "utf8")).toBe('{"chainId":133}');
    expect(existsSync(join(MIRROR_DIR, "evidence", "view", "spread.json")), "a view the origin lacks is absent").toBe(
      false,
    );
    expect(existsSync(join(MIRROR_DIR, "record", "2026-12-02.jsonl.part"))).toBe(false);

    hits.length = 0;
    served["2026-12-02.jsonl"] = '{"seq":1}\n{"seq":2}\n';
    await refreshMirror(env());
    const dayFetches = hits.filter((h) => h.startsWith("/files/record/"));
    expect(dayFetches, "the grown file only").toEqual(["/files/record/2026-12-02.jsonl"]);
    expect(readFileSync(join(MIRROR_DIR, "record", "2026-12-02.jsonl"), "utf8")).toBe('{"seq":1}\n{"seq":2}\n');
  });

  it("drops a day file the origin no longer has, and keeps its copies when the origin is down", async () => {
    delete served["2026-12-01.jsonl"];
    await refreshMirror(env());
    expect(existsSync(join(MIRROR_DIR, "record", "2026-12-01.jsonl"))).toBe(false);
    down = true;
    await refreshMirror(env());
    expect(mirrorStatus().error).toMatch(/answered 503/);
    expect(readFileSync(join(MIRROR_DIR, "record", "2026-12-02.jsonl"), "utf8")).toContain('"seq":2');
    down = false;
    await refreshMirror(env());
    expect(mirrorStatus().error).toBeNull();
  });

  it("sends the chain read the origin's secret, and only when one is set", async () => {
    const { pacedFetch } = await import("../../src/server/live");
    const seen: (string | null)[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_i, init) => {
      seen.push(new Headers(init?.headers).get("x-daruma-origin"));
      return new Response("{}", { status: 200 });
    });
    await pacedFetch("http://127.0.0.1:9/rpc", { method: "POST" });
    vi.stubEnv("DARUMA_ORIGIN_SECRET", "s".repeat(32));
    await pacedFetch("http://127.0.0.1:9/rpc", { method: "POST", headers: { "content-type": "application/json" } });
    vi.unstubAllEnvs();
    spy.mockRestore();
    expect(seen).toEqual([null, "s".repeat(32)]);
  });
});
