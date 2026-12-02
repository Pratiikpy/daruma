/**
 * The deployment this app serves: its chain, RPC, vault and arbitrage executor, from the environment or from the
 * deployment file of the chain named there. Its own module, with no imports from the app, so anything may read it.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Address } from "viem";

const RPC: Readonly<Record<number, string>> = { 133: "https://testnet.hsk.xyz", 177: "https://mainnet.hsk.xyz" };

export interface LiveConfig {
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly vault: Address;
  /** The vault's ArbExecutor (`DARUMA_ARB`, or the deployment file's `contracts.arb`); null when none is deployed. */
  readonly arb: Address | null;
}

/** Where the deployment manifests are: `DARUMA_DEPLOYMENTS_DIR` (a host that copies them from the origin), else the
 *  repository's `deployments/` beside the app. */
export function deploymentsDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.DARUMA_DEPLOYMENTS_DIR ?? join(process.cwd(), "..", "deployments");
}

/** From the environment, or the deployment file of the chain named there. */
export function configFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): LiveConfig {
  const chainId = Number(env.DARUMA_CHAIN_ID ?? "133");
  const rpcUrl = env.DARUMA_RPC_URL ?? RPC[chainId];
  if (!rpcUrl) throw new Error(`no RPC known for chain ${chainId}: set DARUMA_RPC_URL`);
  let vault = env.DARUMA_VAULT;
  let arb = env.DARUMA_ARB;
  if (!vault) {
    const file = join(deploymentsDir(env), `${chainId}.json`);
    const contracts = (JSON.parse(readFileSync(file, "utf8")) as { contracts: { vault: string; arb?: string } })
      .contracts;
    vault = contracts.vault;
    arb ??= contracts.arb;
  }
  return { chainId, rpcUrl, vault: getAddress(vault), arb: arb ? getAddress(arb) : null };
}
