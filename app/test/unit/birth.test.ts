// The birth-block search starts at the deployment's first block when the configuration names it (F1): on a fork, every
// probe below the fork would go to the chain it copies.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as { __darumaBirth?: unknown }).__darumaBirth;
  vi.resetModules();
});

function chain(born: bigint) {
  const probes: bigint[] = [];
  const client = {
    getChainId: async () => 177,
    getCode: async ({ blockNumber }: { blockNumber: bigint }) => (
      probes.push(blockNumber),
      blockNumber >= born ? "0x60" : "0x"
    ),
  };
  return { client, probes };
}

describe("the birth block", () => {
  it("is found from the deployment's first block, never probing below it", async () => {
    vi.stubEnv("DARUMA_FROM_BLOCK", "30811590");
    const { birthBlock } = await import("../../src/server/birth");
    const { client, probes } = chain(30_811_612n);
    expect(await birthBlock(client as never, "0x00000000000000000000000000000000000000A1", 30_812_000n)).toBe(
      30_811_612n,
    );
    expect(probes.every((b) => b >= 30_811_590n)).toBe(true);
    expect(probes.length).toBeLessThanOrEqual(9);
  });

  it("searches from genesis without it, and ignores a value that is not a block number", async () => {
    vi.stubEnv("DARUMA_FROM_BLOCK", "soon");
    const { birthBlock, fromBlock } = await import("../../src/server/birth");
    expect(fromBlock()).toBe(0n);
    const { client } = chain(1_234n);
    expect(await birthBlock(client as never, "0x00000000000000000000000000000000000000A2", 30_812_000n)).toBe(1_234n);
  });
});
