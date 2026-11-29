/**
 * The owner's signed mandate, carried to the chain by the gateway's keeper so the owner pays no gas (PRD C5'). The app
 * holds no key and only the gateway's relay token, which opens nothing but this relay and the reads that follow it
 * (`gateway/src/http/scope.ts`). It checks the signature is the owner's over exactly these limits at the vault's
 * current nonce and that the vault would accept the call, then hands it to the gateway, whose preflight simulates it
 * again before it spends a nonce; the vault checks the signature a third time on chain. The app offers this route for
 * tightenings, but the vault accepts any mandate its owner signed (a looser one is queued), so the check is the
 * signature, not the direction.
 */
import "server-only";
import { encodeFunctionData, keccak256, type Hex, type PublicClient } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { invalid, typedData, type Mandate } from "../lib/controls/mandate";
import type { ControlFacts } from "./controls";

export interface GatewayConfig {
  readonly url: string;
  /** The relay token: never the operator's token, which also opens halts and cancels. */
  readonly token: string | undefined;
  /** The most the keeper may spend on gas for one relay, in wei. */
  readonly feeCeilingWei: bigint;
}

export function gatewayFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): GatewayConfig {
  return {
    url: (env.DARUMA_GATEWAY_URL ?? "http://127.0.0.1:15888").replace(/\/$/, ""),
    token: env.DARUMA_GATEWAY_RELAY_TOKEN,
    feeCeilingWei: BigInt(env.DARUMA_RELAY_FEE_CEILING_WEI ?? "10000000000000000"),
  };
}

/** The longest a signature may stay valid: long enough to sign on a phone, short enough not to linger. */
export const MAX_SIGNATURE_LIFE_S = 30 * 60;

/** The vault (or the owner's own words) refuses this: the request cannot succeed as sent. */
export class RelayRefused extends Error {}
/** The chain could not be asked: nothing was decided. */
export class ChainUnavailable extends Error {}

/** Revert data anywhere in a viem error chain, or null when the call failed without the vault answering. */
function revertData(e: unknown): Hex | null {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d)) return d as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

/** The setMandateWithSig call for these terms: what the gateway's id and the vault both see. */
export function relayCall(mandate: Mandate, deadline: bigint, signature: Hex): Hex {
  return encodeFunctionData({
    abi: mandateVaultAbi,
    functionName: "setMandateWithSig",
    args: [mandate, deadline, signature],
  });
}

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
  // the deadline is fixed when the proposal is made, so a fresh signature needs a fresh proposal
  if (deadline <= BigInt(f.blockTime)) {
    throw new RelayRefused("The signature has expired; propose again and sign the new card.");
  }
  if (deadline > BigInt(f.blockTime + MAX_SIGNATURE_LIFE_S)) {
    throw new RelayRefused("The signature is valid for too long; sign the one the app offers.");
  }
  const verify = (nonce: bigint) =>
    client.verifyTypedData({
      address: f.owner,
      ...typedData(mandate, { chainId: f.chainId, vault: f.vault, nonce, deadline }),
      signature,
      blockNumber: f.block,
    });
  // an account's signature, or a contract wallet's through ERC-1271
  if (!(await verify(f.sigNonce))) {
    // the owner's, but made before another change moved the nonce: say that, not "not the owner's"
    for (let back = 1n; back <= 3n && back <= f.sigNonce; back++) {
      if (await verify(f.sigNonce - back)) {
        throw new RelayRefused(
          "This was signed before another change to your limits; propose again and sign the new card.",
        );
      }
    }
    throw new RelayRefused("The signature is not the vault owner's over these limits.");
  }
  // the vault itself, at this block, from a stranger: what the relay will meet
  await client
    .call({ to: f.vault, data: relayCall(mandate, deadline, signature), blockNumber: f.block })
    .catch((e: unknown) => {
      if (revertData(e) === null) throw new ChainUnavailable("I could not ask the vault just now; nothing was sent.");
      const line = e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e);
      throw new RelayRefused(`The vault would refuse this: ${line}`);
    });
}

export interface Relayed {
  readonly intentId: Hex;
  /** The gateway's state, or UNKNOWN when it may have taken the call but did not answer in time. */
  readonly state: string;
}

/** The gateway's id for a relayed call: the hash of its call data (gateway `Engine.submit`). */
export function approvalIdOf(mandate: Mandate, deadline: bigint, signature: Hex): Hex {
  return keccak256(relayCall(mandate, deadline, signature));
}

/** The gateway's intent id for an approval id on a chain (`engine.ts`: the chain id in 4 bytes, then the approval id). */
export function intentIdOf(chainId: number, approvalId: Hex): Hex {
  return keccak256(`0x${chainId.toString(16).padStart(8, "0")}${approvalId.slice(2)}`);
}

/**
 * Hand the call to the gateway's keeper. One call is one intent: sending it twice returns the same one. When the gateway
 * does not answer in time the call may already be in its journal, so the intent's id (which can be computed) comes back
 * with the state UNKNOWN, and the card follows it instead of saying nothing changed.
 */
export async function relay(
  g: GatewayConfig,
  chainId: number,
  mandate: Mandate,
  deadline: bigint,
  signature: Hex,
): Promise<Relayed> {
  const approvalId = approvalIdOf(mandate, deadline, signature);
  const body = {
    approvalId,
    terms: { kind: "mandateWithSig", mandate, deadline, signature },
    feeCeilingWei: g.feeCeilingWei,
    deadlineUnix: Number(deadline),
  };
  let res: Response;
  try {
    res = await fetch(`${g.url}/v1/keeper/intents`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": approvalId,
        ...(g.token ? { authorization: `Bearer ${g.token}` } : {}),
      },
      body: JSON.stringify(body, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    // a refused connection means the gateway never saw the call; a timeout means it may have
    const timedOut = (e as { name?: string }).name === "TimeoutError";
    if (!timedOut) throw new Error("the gateway could not be reached; nothing was sent");
    return { intentId: intentIdOf(chainId, approvalId), state: "UNKNOWN" };
  }
  const json = (await res.json().catch(() => ({}))) as {
    intentId?: Hex;
    state?: string;
    error?: { code?: string; message?: string };
  };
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

/** Where a relayed call stands, from the gateway's journal; null when the gateway holds no such intent. */
export async function relayStatus(g: GatewayConfig, intentId: Hex): Promise<RelayStatus | null> {
  const res = await fetch(`${g.url}/v1/keeper/intents/${intentId}`, {
    headers: g.token ? { authorization: `Bearer ${g.token}` } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the gateway did not answer for ${intentId}: ${res.status}`);
  const json = (await res.json()) as {
    intent: { state: string; state_reason?: string | null };
    attempts?: { tx_hash?: Hex }[];
  };
  const last = json.attempts?.at(-1)?.tx_hash ?? null;
  return { state: json.intent.state, reason: json.intent.state_reason ?? null, txHash: last };
}
