/**
 * The one call the owner's wallet makes for each route that needs a transaction (PRD C5'). Built in one place so the
 * card shows, and the wallet sends, exactly the call the proposal describes.
 */
import { encodeFunctionData, stringToHex, type Address, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { Route } from "./proposal";

/** Why entries were paused, as the vault records it: the owner, from the controls. */
export const OWNER_PAUSE_REASON: Hex = stringToHex("OWNER: paused from the controls", { size: 32 });

export interface WalletCall {
  readonly to: Address;
  readonly data: Hex;
}

/** The transaction for a route, or null for the signed route, which needs a signature rather than a transaction. */
export function walletCall(route: Route, vault: Address): WalletCall | null {
  switch (route.kind) {
    case "sign":
      return null;
    case "queue":
      return {
        to: vault,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "setMandate", args: [route.mandate] }),
      };
    case "disablePool":
      return {
        to: vault,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "disablePool", args: [route.pool, true] }),
      };
    case "queuePool":
      return {
        to: vault,
        data: encodeFunctionData({
          abi: mandateVaultAbi,
          functionName: "queuePool",
          args: [route.pool, route.minLiquidity],
        }),
      };
    case "pauseEntries":
      return {
        to: vault,
        data: encodeFunctionData({ abi: mandateVaultAbi, functionName: "pauseEntries", args: [OWNER_PAUSE_REASON] }),
      };
  }
}
