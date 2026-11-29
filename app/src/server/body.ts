/**
 * A request body read to at most `limit` bytes. Reading stops at the limit, so an oversized body costs no more memory
 * than the limit, whatever its Content-Length claims.
 */
import "server-only";

export class BodyTooLarge extends Error {}

export async function readJson(req: Request, limit: number): Promise<unknown> {
  const claimed = Number(req.headers.get("content-length") ?? "0");
  if (claimed > limit) throw new BodyTooLarge(`the body is over ${limit} bytes`);
  if (req.body === null) return null;
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new BodyTooLarge(`the body is over ${limit} bytes`);
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}
