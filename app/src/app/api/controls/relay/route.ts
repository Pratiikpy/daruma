// The owner's signed tightening, checked and handed to the gateway's keeper to send (PRD C5'). The signature is the
// owner's authority; this route adds none of its own and holds no key.
import { NextRequest } from "next/server";
import type { Hex } from "viem";
import { mandateFromWire, toJson } from "../../../../lib/controls/wire";
import { readControlFacts } from "../../../../server/controls";
import { ChainUnavailable, checkSigned, gatewayFromEnv, relay, RelayRefused } from "../../../../server/relay";
import { BodyTooLarge, readJson } from "../../../../server/body";
import { live } from "../../../../server/live";
import { limited } from "../../../../server/limit";
import { busyAnswer, busyResponse } from "../../../../server/busy";
import { labelled } from "../../../../server/mode";

export const dynamic = "force-dynamic";

const reply = (v: unknown, status = 200): Response =>
  new Response(toJson(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** A mandate, a deadline and a signature (an ERC-1271 wallet's at most 1 KB) fit well inside this. */
const MAX_BODY = 8_192;

async function handlePOST(req: NextRequest): Promise<Response> {
  let body: Record<string, unknown> | null;
  try {
    const parsed = await readJson(req, MAX_BODY);
    body =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
  } catch (e) {
    if (e instanceof BodyTooLarge) return reply({ error: { code: "PAYLOAD_TOO_LARGE", message: e.message } }, 413);
    throw e;
  }
  let mandate, deadline: bigint, signature: Hex;
  try {
    if (body === null) throw new Error("send { mandate, deadline, signature }");
    mandate = mandateFromWire(body.mandate as Record<string, unknown>);
    if (typeof body.deadline !== "string" || !/^\d{1,20}$/.test(body.deadline))
      throw new Error("deadline is not a number");
    deadline = BigInt(body.deadline);
    if (typeof body.signature !== "string" || !/^0x([0-9a-fA-F]{2}){65,1024}$/.test(body.signature)) {
      throw new Error("signature is not a hex signature");
    }
    signature = body.signature as Hex;
  } catch (e) {
    return reply({ error: { code: "INVALID_PARAMS", message: (e as Error).message } }, 400);
  }
  // counted only now: a malformed request costs no chain read and must not spend the owner's allowance
  const slow = limited(req, "relay");
  if (slow !== null) return slow;
  const l = live();
  try {
    const f = await readControlFacts(l.client, l.config.vault);
    await checkSigned(l.client, f, mandate, deadline, signature);
    const r = await relay(gatewayFromEnv(), f.chainId, mandate, deadline, signature);
    return reply(r, 202);
  } catch (e) {
    if (e instanceof RelayRefused) return reply({ error: { code: "REFUSED", message: e.message } }, 422);
    const busy = busyAnswer(e);
    if (busy !== null) return busyResponse(busy);
    if (e instanceof ChainUnavailable) return reply({ error: { code: "CHAIN_UNAVAILABLE", message: e.message } }, 503);
    return reply({ error: { code: "RELAY_UNAVAILABLE", message: (e as Error).message.split("\n")[0] } }, 503);
  }
}

export async function POST(...args: Parameters<typeof handlePOST>): Promise<Response> {
  return labelled(await handlePOST(...args));
}
