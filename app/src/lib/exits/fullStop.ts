/**
 * The order of a full stop (F7 security review, M1): what cannot fail goes first. Halting the vault and revoking the
 * agent's key come before any exit, so an exit that fails in a falling market can never leave a possibly compromised key
 * live; the exits follow, each with its own floor.
 */
import type { Address, Hex } from "viem";

export interface StopCall {
  readonly to: Address;
  readonly data: Hex;
}

export function fullStopCalls(
  s: { readonly paused: boolean; readonly revoke: boolean },
  calls: { readonly pause: StopCall; readonly revoke: StopCall },
  exits: readonly StopCall[],
): StopCall[] {
  return [...(s.paused ? [] : [calls.pause]), ...(s.revoke ? [calls.revoke] : []), ...exits];
}
