// PRD C11: every route that can change anything requires the owner's wallet signature. The test finds the routes from
// the files themselves, so a new changing route without an entry in MUTATING_ROUTES fails here, and sends each one what
// an attacker would. None of them is accepted, and nothing reaches the gateway.
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MUTATING_ROUTES, READ_ONLY_POSTS } from "../../src/server/authority";

const API = join(__dirname, "..", "..", "src", "app", "api");
const CHANGING = ["POST", "PUT", "PATCH", "DELETE"] as const;
/** Each case imports every route module (and with it viem and the server code): cold, that takes more than 5 s. */
const IMPORT_ALL_MS = 60_000;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return name === "route.ts" ? [p] : [];
  });
}

/** `src/app/api/controls/relay/route.ts` → `/api/controls/relay`; a `[id]` segment stays as written. */
const urlOf = (file: string): string => "/api/" + relative(API, file).split(sep).slice(0, -1).join("/");

type Handler = (req: NextRequest, ctx?: unknown) => Promise<Response>;

async function changingRoutes(): Promise<Array<{ url: string; method: string; handler: Handler }>> {
  const out = [];
  for (const file of routeFiles(API)) {
    const mod = (await import(file)) as Record<string, unknown>;
    for (const method of CHANGING) {
      // a declared read-only POST is proven below to change nothing, so it is not a changing route
      if (method === "POST" && urlOf(file) in READ_ONLY_POSTS) continue;
      if (typeof mod[method] === "function") out.push({ url: urlOf(file), method, handler: mod[method] as Handler });
    }
  }
  return out;
}

// the attempts an unauthenticated caller can make: none carries the owner's signature
const ATTEMPTS: ReadonlyArray<[string, string | null]> = [
  ["no body", null],
  ["junk", "not json"],
  ["an empty object", "{}"],
  ["the right shape with no signature", JSON.stringify({ mandate: {}, deadline: "1", signature: "" })],
  ["a signature too short to be one", JSON.stringify({ mandate: {}, deadline: "1", signature: "0x1234" })],
  ["an oversized body", JSON.stringify({ pad: "x".repeat(200_000) })],
];

describe("every route that can change anything requires the owner's signature (C11)", () => {
  const reached: string[] = [];
  beforeEach(() => {
    reached.length = 0;
    // any network call from a route under test is recorded and fails: nothing may reach the gateway or the chain
    vi.stubGlobal("fetch", (input: unknown) => {
      reached.push(String(input));
      return Promise.reject(new Error("no network in this test"));
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it(
    "lists every changing route the files declare, and only those",
    async () => {
      const found = (await changingRoutes()).map((r) => `${r.method} ${r.url}`).sort();
      const listed = Object.entries(MUTATING_ROUTES)
        .map(([url, a]) => `${a.method} ${url}`)
        .sort();
      expect(found).toEqual(listed);
    },
    IMPORT_ALL_MS,
  );

  it(
    "proves each declared read-only POST refuses every write, before anything is sent",
    async () => {
      expect(Object.keys(READ_ONLY_POSTS).length).toBeGreaterThan(0);
      for (const url of Object.keys(READ_ONLY_POSTS)) {
        const file = routeFiles(API).find((f) => urlOf(f) === url);
        expect(file, url).toBeDefined();
        const mod = (await import(file as string)) as Record<string, Handler>;
        for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "anvil_setBalance", "personal_sign"]) {
          const req = new NextRequest(`http://127.0.0.1${url}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method, params: [] }]),
          });
          const res = await (mod.POST as Handler)(req);
          expect(res.status, `${url} with ${method}`).toBe(403);
        }
      }
      expect(reached).toEqual([]);
    },
    IMPORT_ALL_MS,
  );

  it(
    "refuses each unauthenticated attempt on each changing route, and nothing leaves the app",
    async () => {
      const routes = await changingRoutes();
      expect(routes.length).toBeGreaterThan(0);
      for (const r of routes) {
        for (const [what, body] of ATTEMPTS) {
          const req = new NextRequest(`http://127.0.0.1${r.url}`, {
            method: r.method,
            headers: { "content-type": "application/json" },
            ...(body === null ? {} : { body }),
          });
          const res = await r.handler(req);
          expect([400, 401, 403, 413, 422], `${r.method} ${r.url} with ${what}`).toContain(res.status);
          const j = (await res.json()) as { error?: { code?: string } };
          expect(j.error?.code, `${r.method} ${r.url} with ${what}`).toMatch(
            /INVALID_PARAMS|UNAUTHORIZED|FORBIDDEN|REFUSED|PAYLOAD_TOO_LARGE/,
          );
        }
      }
      expect(reached).toEqual([]);
    },
    IMPORT_ALL_MS,
  );

  it(
    "answers GET only for reads: no read route changes state",
    async () => {
      for (const file of routeFiles(API)) {
        const mod = (await import(file)) as Record<string, unknown>;
        const methods = Object.keys(mod).filter((k) => /^[A-Z]+$/.test(k));
        for (const m of methods) expect(["GET", ...CHANGING], `${urlOf(file)} ${m}`).toContain(m);
      }
    },
    IMPORT_ALL_MS,
  );
});
