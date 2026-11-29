// Z7c: an engine with nothing to advance costs the RPC nothing. Measured before: the idle gateway made 71 requests a
// minute, the two engines reading the head and the fee history on every pass.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { ChainClient } from "../../src/chain/client.js";
import { Engine } from "../../src/engine/engine.js";
import { Journal } from "../../src/engine/journal.js";

/** A chain that counts every read and answers none: an idle pass must not reach it. */
function countingChain() {
  let reads = 0;
  const refuse = () => {
    reads++;
    throw new Error("an idle pass read the chain");
  };
  const client = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "public" ? new Proxy({}, { get: () => refuse }) : prop === "then" ? undefined : refuse,
    },
  ) as unknown as ChainClient;
  return { client, reads: () => reads };
}

describe("an idle engine", () => {
  it("reads nothing from the chain when no intent is unsettled, and still holds its lease", async () => {
    const chain = countingChain();
    const journal = new Journal(join(mkdtempSync(join(tmpdir(), "daruma-idle-")), "j.sqlite"), "133:agent", "idle");
    const signer = privateKeyToAccount(generatePrivateKey());
    const engine = new Engine({
      client: chain.client,
      journal,
      signer,
      wiring: {
        chainId: 133,
        agent: signer.address,
        vault: "0x58767cdfc12aa4b289f2cb330b35960058db58fa",
        book: "0x7d0a905327634f0e48b88bf44518f9c5fff61684",
      },
    });
    for (let i = 0; i < 5; i++) await engine.tick();
    expect(chain.reads()).toBe(0);
    expect(engine.lease().held).toBe(true);
    journal.close();
  });
});
