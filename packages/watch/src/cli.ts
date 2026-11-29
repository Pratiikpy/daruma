/**
 * `pnpm --filter @daruma/watch status --network 133` prints the outside watcher's status for a deployment, read from
 * the chain alone, and exits 0 when all is well, 1 on a warning and 2 when the agent or the keeper is down: a cron
 * job or a monitor can run it on any machine with nothing but this repository and a public RPC.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, defineChain, http, type Address } from "viem";
import { judge } from "./judge.js";
import { readFacts } from "./read.js";

const RPC: Readonly<Record<string, string>> = { "133": "https://testnet.hsk.xyz", "177": "https://mainnet.hsk.xyz" };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const network = arg("network") ?? "133";
const rpc = arg("rpc") ?? RPC[network];
if (!rpc) throw new Error(`no public RPC known for chain ${network}; pass --rpc`);
const deployment = JSON.parse(
  readFileSync(fileURLToPath(new URL(`../../../deployments/${network}.json`, import.meta.url)), "utf8"),
) as { contracts?: { vault?: string }; vault?: string };
const vault = (arg("vault") ?? deployment.contracts?.vault ?? deployment.vault) as Address | undefined;
if (!vault) throw new Error(`deployments/${network}.json names no vault; pass --vault`);

const chain = defineChain({
  id: Number(network),
  name: `HSK Chain ${network}`,
  nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
const client = createPublicClient({ chain, transport: http(rpc, { retryCount: 4, retryDelay: 1_500 }) });
const status = judge(await readFacts(client, vault));
process.stdout.write(`${JSON.stringify(status, null, 2)}\n${status.header}\n`);
process.exitCode = status.level === "ok" ? 0 : status.level === "warn" ? 1 : 2;
