// Which requests were made with the relay token (PRD C11). The web-facing app holds only this token, never the
// operator's: it may relay an owner-signed mandate and read where a relayed one stands, and nothing else, so a
// compromise of the app cannot clear a halt, cancel a keeper's stop-out or submit any other call.
import type { FastifyRequest } from "fastify";

const relayed = new WeakSet<FastifyRequest>();

export function markRelay(req: FastifyRequest): void {
  relayed.add(req);
}

export function isRelay(req: FastifyRequest): boolean {
  return relayed.has(req);
}

/**
 * The only routes the relay token opens: relay a signed mandate to the keeper and read its state, count pending trades,
 * and hand over or list the owner's signed rules (HUMAN 14; the rule route checks the owner's signature itself).
 */
export function relayMayCall(method: string, url: string): boolean {
  const path = url.split("?")[0] ?? "";
  if (method === "POST") return path === "/v1/keeper/intents" || path === "/v1/rules";
  if (method === "GET")
    return /^\/v1\/keeper\/intents\/0x[0-9a-fA-F]{64}$/.test(path) || path === "/v1/intents" || path === "/v1/rules";
  return false;
}
