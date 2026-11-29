/**
 * HSK Chain's public RPC asking the server to wait (Z7b): the error the server's paced reads throw while it does, and
 * how to find it inside whatever error a library wrapped it in. Its own module, with no imports, so every reader can use
 * it without importing the live service.
 */

/** Thrown by the server's own reads while the RPC has asked it to wait: nothing is sent until `until` (ms). */
export class RpcBusyError extends Error {
  constructor(readonly until: number) {
    super(`the RPC asked us to wait until ${new Date(until).toISOString()}`);
    this.name = "RpcBusyError";
  }
}

/** The time a read may be tried again, when `e` (or anything it was caused by) is the RPC asking to wait. */
export function busyUntil(e: unknown): number | null {
  for (let x: unknown = e, depth = 0; x !== null && x !== undefined && depth < 8; depth++) {
    if (x instanceof RpcBusyError) return x.until;
    if (typeof x === "object" && (x as { name?: unknown }).name === "RpcBusyError") {
      const until = (x as { until?: unknown }).until;
      if (typeof until === "number") return until;
    }
    x = (x as { cause?: unknown }).cause;
  }
  return null;
}
