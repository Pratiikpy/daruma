// PRD C5' against HSK Chain testnet: the queued-changes list read from the vault, and its apply and cancel calls put to
// the vault itself (eth_call): cancel from the owner is accepted and from a stranger refused in plain words; apply is
// accepted exactly when the list says ready, and otherwise refused with the time it can be applied.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { explainRevert } from "../../src/lib/controls/errors";
import { queuedChanges } from "../../src/lib/controls/queued";
import { readControlFacts } from "../../src/server/controls";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

function revertOf(e: unknown): Hex | null {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur !== null && typeof cur === "object"; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === "string" && d.startsWith("0x")) return d as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

const ask = (from: `0x${string}`, call: { to: `0x${string}`; data: Hex }, blockNumber: bigint) =>
  client
    .call({ account: from, to: call.to, data: call.data, blockNumber })
    .then(() => null)
    .catch((e: unknown) => revertOf(e) ?? ("0x" as Hex));

describe("queued changes on the testnet vault", () => {
  it("lists the queued mandate, and the vault agrees with what the list offers", async () => {
    const f = await readControlFacts(client, config.vault);
    const list = queuedChanges({ now: f.blockTime, mandate: f.mandate, ...f.pending }, f.vault);
    const q = list.find((x) => x.kind === "mandate");
    if (q === undefined) {
      // nothing queued right now: the list is empty and that is all there is to check
      expect(f.pending.queuedMandate).toBeNull();
      return;
    }
    const ctx = f;
    // cancel: the owner may, a stranger may not
    expect(await ask(f.owner, q.cancel, f.block)).toBeNull();
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    const refused = await ask(stranger, q.cancel, f.block);
    expect(refused).not.toBeNull();
    expect(explainRevert(refused as Hex, ctx).en).toBe("Only the owner or the guardian can do this.");
    // apply: anyone, exactly when ready
    const applied = await ask(stranger, q.apply, f.block);
    if (q.state === "ready") expect(applied).toBeNull();
    else {
      expect(applied).not.toBeNull();
      const s = explainRevert(applied as Hex, ctx).en;
      if (q.state === "waiting") expect(s).toMatch(/^That change can be applied from 20\d\d-/);
    }
  }, 120_000);
});
