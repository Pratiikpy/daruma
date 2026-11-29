// The public RPC's 429 answers carry `Retry-After: 300`; the app's transport caps the wait so a page never hangs on it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cappedFetch, MAX_RETRY_AFTER_S } from "../../src/server/live";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, retryAfter: string | null) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response("{}", { status, headers: retryAfter === null ? {} : { "retry-after": retryAfter } }),
    ),
  );

describe("the RPC transport", () => {
  it("caps a long Retry-After on a 429", async () => {
    answer(429, "300");
    const r = await cappedFetch("https://rpc.example", {});
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe(String(MAX_RETRY_AFTER_S));
  });

  it("leaves a short wait, a missing one, and every other answer as they are", async () => {
    answer(429, "2");
    expect((await cappedFetch("https://rpc.example", {})).headers.get("retry-after")).toBe("2");
    answer(429, null);
    expect((await cappedFetch("https://rpc.example", {})).headers.get("retry-after")).toBeNull();
    answer(200, "300");
    expect((await cappedFetch("https://rpc.example", {})).headers.get("retry-after")).toBe("300");
  });
});
