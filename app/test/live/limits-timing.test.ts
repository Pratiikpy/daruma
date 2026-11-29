// How long the reads behind the Limits screen take against the public testnet RPC, cold and warm, through the app's own
// client (whose transport caps the RPC's five-minute Retry-After): the screen must open within PRD Q5's bound.
import { describe, expect, it } from "vitest";
import { readLimitsFacts } from "../../src/server/limits";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });

describe("reading the Limits facts", () => {
  it("is fast once the history is scanned", async () => {
    const client = clientFor(config);
    const times: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t0 = performance.now();
      await readLimitsFacts(client, config.vault);
      times.push(Math.round(performance.now() - t0));
    }
    console.info(`cold ${times[0]} ms, warm ${times.slice(1).join(", ")} ms`);
    expect(Math.max(...times.slice(1))).toBeLessThan(5_000);
  }, 600_000);
});
