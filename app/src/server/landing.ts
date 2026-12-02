/**
 * The landing page's reads (E6): the limits reader the limits screen uses (shared per block, with its deadlines and
 * last good reading), the price watch's latest view, and every contract from the deployment record with its verified
 * source. Nothing here writes.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentsDir } from "./config";
import { getAddress, type Address } from "viem";
import { evidenceDir, readSpread, SPREAD_STALE_MS, type SpreadView } from "./desk";
import { readLimits, type LimitsRead } from "./limits";
import { live } from "./live";

export interface ContractLine {
  /** "MandateVault", "TradeGates", … */
  readonly name: string;
  readonly address: Address;
  /** Where its verified source can be read, when the deployment recorded one. */
  readonly source: string | null;
  readonly library: boolean;
}

/** The names the deployment record uses for its three contracts. */
const MAIN: Readonly<Record<string, string>> = { vault: "MandateVault", book: "DecisionBook", feed: "ReferenceFeed" };

/** Every contract and library of this vault's deployment, or none when the record is of another vault. */
export function deployedContracts(chainId: number, vault: Address, cwd?: string): readonly ContractLine[] {
  let d: {
    contracts?: Record<string, string>;
    libraries?: Record<string, string>;
    sources?: { links?: Record<string, string> };
  };
  try {
    const dir = cwd === undefined ? deploymentsDir() : join(cwd, "..", "deployments");
    d = JSON.parse(readFileSync(join(dir, `${chainId}.json`), "utf8")) as typeof d;
  } catch {
    return [];
  }
  if (d.contracts?.vault === undefined || getAddress(d.contracts.vault) !== getAddress(vault)) return [];
  const links = new Map<string, string>();
  for (const [k, v] of Object.entries(d.sources?.links ?? {})) {
    const name = k.split(":").pop();
    if (name !== undefined && /^https:\/\//.test(v)) links.set(name, v);
  }
  const main = Object.entries(d.contracts)
    .filter(([k]) => MAIN[k] !== undefined)
    .map(([k, a]) => ({ name: MAIN[k] as string, address: getAddress(a), library: false }));
  const libs = Object.entries(d.libraries ?? {}).map(([k, a]) => ({
    name: k.split(":").pop() ?? k,
    address: getAddress(a),
    library: true,
  }));
  return [...main, ...libs].map((c) => ({ ...c, source: links.get(c.name) ?? null }));
}

export interface LandingRead {
  readonly spread: { readonly view: SpreadView | null; readonly why: string | null };
  readonly spreadStaleMs: number;
  readonly contracts: readonly ContractLine[];
  readonly chainId: number;
}

/** What the page's opening needs at once: a file read and the deployment record, no call to the chain. */
export async function readLanding(): Promise<LandingRead> {
  const l = live();
  return {
    spread: await readSpread(evidenceDir()),
    spreadStaleMs: SPREAD_STALE_MS,
    contracts: deployedContracts(l.config.chainId, l.config.vault),
    chainId: l.config.chainId,
  };
}

/** The vault's limits, through the limits screen's shared reader; streamed into the page when they arrive. */
export function readLandingLimits(): Promise<LimitsRead> {
  const l = live();
  return readLimits(l.client, l.config.vault);
}
