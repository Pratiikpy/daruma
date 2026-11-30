/** The node's mode, read once per client from `web3_clientVersion` (`lib/mode.ts`). */
import "server-only";
import type { PublicClient } from "viem";
import { modeOf, type Mode } from "../lib/mode";

const MODES = new WeakMap<PublicClient, Promise<Mode>>();
const KNOWN = new WeakMap<PublicClient, Mode>();

/** The mode once read, without asking the node: a refusal or an empty answer never sends a request to label itself.
 *  Every figure comes from a card read, which reads the mode first, so no figure is ever unlabelled. */
export function knownMode(client: PublicClient): Mode | null {
  return KNOWN.get(client) ?? null;
}

export function readMode(client: PublicClient): Promise<Mode> {
  let m = MODES.get(client);
  if (m === undefined) {
    m = client
      .request({ method: "web3_clientVersion" })
      .then((v) => {
        const mode = modeOf(typeof v === "string" ? v : null);
        KNOWN.set(client, mode);
        return mode;
      })
      // no answer is never taken for "live": a stalled paper node must not relabel paper figures as real. The read
      // fails, so no figure is shown until the node has said what it is; the next read asks again
      .catch((e: unknown) => {
        MODES.delete(client);
        throw new Error(`the node did not say what it is (web3_clientVersion): ${(e as Error).message.split("\n")[0]}`);
      });
    MODES.set(client, m);
  }
  return m;
}
