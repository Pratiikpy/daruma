/**
 * The label every API answer carries: an `x-daruma-mode` header on every response, and a `mode` field in every JSON
 * body, so a paper figure stays labelled wherever it travels (PRODUCT 3 rule 8). The mode is the node's own
 * (`nodeMode.ts`).
 */
import "server-only";
import { liveIfStarted } from "./live";
import { knownMode } from "./nodeMode";

export const MODE_HEADER = "x-daruma-mode";

/** The response with its mode header, and its JSON body (if an object) with a `mode` field. */
/**
 * ``body: false`` keeps a body exactly as sent: the RPC relay's answers are the node's own JSON-RPC, never edited.
 */
export async function labelled(res: Response, { body: edit = true }: { body?: boolean } = {}): Promise<Response> {
  // "unread" only before the first card read: such an answer carries no figure to label
  // the live service's card carries the mode read with it: the service is shared across the process, while a module's
  // own cache is not (Next.js bundles each route separately)
  const l = liveIfStarted();
  const mode = l?.card?.mode ?? (l === null ? null : knownMode(l.client)) ?? "unread";
  const headers = new Headers(res.headers);
  headers.set(MODE_HEADER, mode);
  if (!edit || !(headers.get("content-type") ?? "").startsWith("application/json") || res.body === null)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, { status: res.status, statusText: res.statusText, headers });
  }
  const out =
    body !== null && typeof body === "object" && !Array.isArray(body) ? JSON.stringify({ mode, ...body }) : text;
  return new Response(out, { status: res.status, statusText: res.statusText, headers });
}
