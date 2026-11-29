// PRD C5' against HSK Chain testnet: the app's EIP-712 digest for a mandate equals the vault's own `mandateDigest`, a
// key-signed tightening verifies against the vault (`eth_call` of setMandateWithSig from a stranger), and a proposal is
// made from the vault's state as read.
import { encodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { digest, typedData } from "../../src/lib/controls/mandate";
import { parse } from "../../src/lib/controls/parse";
import { propose } from "../../src/lib/controls/proposal";
import { explainRevert } from "../../src/lib/controls/errors";
import { readControlFacts } from "../../src/server/controls";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

describe("the controls against the testnet vault", () => {
  it("computes the same EIP-712 digest as the vault", async () => {
    const f = await readControlFacts(client, config.vault);
    const deadline = BigInt(f.blockTime + 3600);
    const next = { ...f.mandate, version: f.mandate.version + 1n, maxTradeQuote: f.mandate.maxTradeQuote / 2n };
    const theirs = await client.readContract({
      address: config.vault,
      abi: mandateVaultAbi,
      functionName: "mandateDigest",
      args: [next, deadline],
      blockNumber: f.block,
    });
    expect(digest(next, { chainId: f.chainId, vault: f.vault, nonce: f.sigNonce, deadline })).toBe(theirs);
  }, 120_000);

  it("proposes from the vault's state, and a stranger's signature is refused by the vault in plain words", async () => {
    const f = await readControlFacts(client, config.vault);
    const p = propose(parse("use smaller trades"), f);
    expect(p.ok && p.route.kind).toBe("sign");
    if (!p.ok || p.route.kind !== "sign") return;
    const deadline = BigInt(f.blockTime + 3600);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const signature = await stranger.signTypedData(
      typedData(p.route.mandate, { chainId: f.chainId, vault: f.vault, nonce: f.sigNonce, deadline }),
    );
    const data = encodeFunctionData({
      abi: mandateVaultAbi,
      functionName: "setMandateWithSig",
      args: [p.route.mandate, deadline, signature],
    });
    const revert = await client
      .call({ to: config.vault, data, account: stranger.address, blockNumber: f.block })
      .then(() => null)
      .catch((e: unknown) => findData(e));
    expect(revert).not.toBeNull();
    const s = explainRevert(revert as Hex, f);
    expect(s.en).toBe("The signature is not the owner's, or it was made for different limits.");
  }, 120_000);
});

function findData(e: unknown): Hex | null {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur !== null && typeof cur === "object"; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === "string" && d.startsWith("0x")) return d as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}
