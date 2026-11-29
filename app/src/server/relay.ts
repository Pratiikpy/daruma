/**
 * The owner's signed mandate, carried to the chain by the gateway's keeper so the owner pays no gas (PRD C5'). The app
 * holds no key: it checks the signature is the owner's over exactly these limits at the vault's current nonce, that the
 * vault would accept them, and hands the signature to the gateway, whose preflight simulates the call again before it
 * spends a nonce. The vault checks the signature a third time on chain.
 */
import "server-only";
import { encodeFunctionData, keccak256, type Hex, type PublicClient } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { invalid, typedData, type Mandate } from "../lib/controls/mandate";
import type { ControlFacts } from "./controls";

export interface GatewayConfig {
  readonly url: string;
  readonly token: string | undefined;
  /** The most the keeper may spend on gas for one relay, in wei. */
  readonly feeCeilingWei: bigint;
}

export function gatewayFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): GatewayConfig {
  return {
    url: (env.DARUMA_GATEWAY_URL ?? "http://127.0.0.1:15888").replace(/\/$/, ""),
    token: env.DARUMA_GATEWAY_TOKEN,
    feeCeilingWei: BigInt(env.DARUMA_RELAY_FEE_CEILING_WEI ?? "10000000000000000"),
  };
}

/** The longest a signature may stay valid: long enough to sign on a phone, short enough not to linger. */
export const MAX_SIGNATURE_LIFE_S = 30 * 60;

export class RelayRefused extends Error {}

/** Every check before the signature leaves the app; throws `RelayRefused` with the reason in plain words. */
export async function checkSigned(
  client: PublicClient,
  f: ControlFacts,
  mandate: Mandate,
  deadline: bigint,
  signature: Hex,
): Promise<void> {
  if (mandate.version !== f.mandate.version + 1n) {
    throw new RelayRefused("These limits were made for an older version of the vault's settings; propose again.");
  }
  const bad = invalid(mandate);
  if (bad !== null) throw new RelayRefused(`The vault would refuse these numbers (${bad}).`);
  if (deadline <= BigInt(f.blockTime)) throw new RelayRefused("The signature has expired; sign again.");
  if (deadline > BigInt(f.blockTime + MAX_SIGNATURE_LIFE_S)) {
    throw new RelayRefused("The signature is valid for too long; sign the one the app offers.");
  }
  // an account's signature, or a contract wallet's through ERC-1271
  const ok = await client.verifyTypedData({
    address: f.owner,
    ...typedData(mandate, { chainId: f.chainId, vault: f.vault, nonce: f.sigNonce, deadline }),
    signature,
    blockNumber: f.block,
  });
  if (!ok) throw new RelayRefused("The signature is not the vault owner's over these limits.");
  // the vault itself, at this block, from a stranger: what the relay will meet
  await client
    .call({
      to: f.vault,
      data: encodeFunctionData({
        abi: mandateVaultAbi,
        functionName: "setMandateWithSig",
        args: [mandate, deadline, signature],
      }),
      blockNumber: f.block,
    })
    .catch((e: unknown) => {
      throw new RelayRefused(
        `The vault would refuse this: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
      );
    });
}

export interface Relayed {
  readonly intentId: Hex;
  readonly state: string;
}

/** Hand the signature to the gateway's keeper. One signature is one intent: sending it twice returns the same one. */
export async function relay(g: GatewayConfig, mandate: Mandate, deadline: bigint, signature: Hex): Promise<Relayed> {
  const approvalId = keccak256(signature);
  const body = {
    approvalId,
    terms: { kind: "mandateWithSig", mandate, deadline, signature },
    feeCeilingWei: g.feeCeilingWei,
    deadlineUnix: Number(deadline),
  };
  const res = await fetch(`${g.url}/v1/keeper/intents`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": approvalId,
      ...(g.token ? { authorization: `Bearer ${g.token}` } : {}),
    },
    body: JSON.stringify(body, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as { intentId?: Hex; state?: string; error?: { code?: string; message?: string } };
  if (!res.ok || json.intentId === undefined) {
    throw new Error(
      `the gateway refused the relay: ${json.error?.code ?? res.status} ${json.error?.message ?? ""}`.trim(),
    );
  }
  return { intentId: json.intentId, state: json.state ?? "PLANNED" };
}

export interface RelayStatus {
  readonly state: string;
  readonly reason: string | null;
  readonly txHash: Hex | null;
}

/** Where a relayed signature stands, from the gateway's journal. */
export async function relayStatus(g: GatewayConfig, intentId: Hex): Promise<RelayStatus> {
  const res = await fetch(`${g.url}/v1/keeper/intents/${intentId}`, {
    headers: g.token ? { authorization: `Bearer ${g.token}` } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`the gateway did not answer for ${intentId}: ${res.status}`);
  const json = (await res.json()) as {
    intent: { state: string; state_reason?: string | null };
    attempts?: { tx_hash?: Hex }[];
  };
  const last = json.attempts?.at(-1)?.tx_hash ?? null;
  return { state: json.intent.state, reason: json.intent.state_reason ?? null, txHash: last };
}
