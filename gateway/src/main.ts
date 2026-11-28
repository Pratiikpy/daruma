// Start the gateway for one network: verify it, load and refresh the pool index, serve HTTP on localhost.
//   GATEWAY_CHAIN_ID  133 (testnet, default) or 177 (mainnet)
//   GATEWAY_PORT      default 15888
//   GATEWAY_HOST      default 127.0.0.1; any other host needs GATEWAY_TOKEN
//   GATEWAY_TOKEN     bearer token required on every route but /v1/health, when set
//   GATEWAY_SOR       "0" to run without HSKSwap's router as a second opinion
//   GATEWAY_AGENT_KEY_FILE  a file holding AGENT_PRIVATE_KEY=0x...; with GATEWAY_VAULT and GATEWAY_BOOK it turns the
//                     transaction engine on. The key is read from the file, held in memory, and never logged.
//   GATEWAY_APPROVAL_KEY_FILE  a file holding APPROVAL_KEY=<64 hex>: the key the risk kernel signs approvals with;
//                     required with the engine. GATEWAY_TOKEN is required with the engine too.
//   GATEWAY_JOURNAL   the engine's journal (default data/journal-<chain id>.sqlite beside the gateway)
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { networkFor } from "./config/networks.js";
import { buildServer } from "./http/server.js";
import { Gateway } from "./service.js";

function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
}

/** The engine's settings from the environment, or undefined when it is not configured. */
function engineOptions(env: NodeJS.ProcessEnv, chainId: number) {
  const keyFile = env.GATEWAY_AGENT_KEY_FILE;
  if (keyFile === undefined) return undefined;
  if (env.GATEWAY_VAULT === undefined || env.GATEWAY_BOOK === undefined) {
    throw new Error("the engine needs GATEWAY_VAULT and GATEWAY_BOOK beside GATEWAY_AGENT_KEY_FILE");
  }
  const key = secretFrom(keyFile, "AGENT_PRIVATE_KEY", /^0x[0-9a-fA-F]{64}$/);
  const approvalFile = env.GATEWAY_APPROVAL_KEY_FILE;
  if (approvalFile === undefined)
    throw new Error("the engine needs GATEWAY_APPROVAL_KEY_FILE: approvals must be the risk kernel's");
  const approvalKey = Buffer.from(secretFrom(approvalFile, "APPROVAL_KEY", /^[0-9a-fA-F]{64}$/), "hex");
  return {
    signer: privateKeyToAccount(key as Hex),
    wiring: { vault: getAddress(env.GATEWAY_VAULT.toLowerCase()), book: getAddress(env.GATEWAY_BOOK.toLowerCase()) },
    journalPath: env.GATEWAY_JOURNAL ?? fileURLToPath(new URL(`../data/journal-${chainId}.sqlite`, import.meta.url)),
    // each process its own owner id: a second gateway on the same host cannot take a live lease
    owner: `${hostname()}:${process.pid}:${randomUUID()}`,
    approvalKey,
  };
}

/** One `NAME=value` line from a secrets file, checked against its shape; never logged. */
function secretFrom(file: string, name: string, shape: RegExp): string {
  const line = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).trim();
  if (value === undefined || !shape.test(value)) throw new Error(`no well-formed ${name} in ${file}`);
  return value;
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const net = networkFor(Number(env.GATEWAY_CHAIN_ID ?? 133));
  const host = env.GATEWAY_HOST ?? "127.0.0.1";
  const port = Number(env.GATEWAY_PORT ?? 15888);
  const token = env.GATEWAY_TOKEN;
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!local && (token === undefined || token.length < 32)) {
    throw new Error("serving beyond localhost needs GATEWAY_TOKEN of at least 32 characters");
  }
  const indexPath = fileURLToPath(new URL(`../.cache/pools-${net.chainId}.json`, import.meta.url));
  const engine = engineOptions(env, net.chainId);
  if (engine !== undefined && (token === undefined || token.length < 32)) {
    throw new Error(
      "the engine signs with the agent key: it needs GATEWAY_TOKEN of at least 32 characters, even on localhost",
    );
  }
  const gw = new Gateway(net, {
    indexPath,
    withSor: env.GATEWAY_SOR !== "0",
    ...(engine === undefined ? {} : { engine }),
  });
  const readiness = await gw.start();
  log("ready", { chainId: net.chainId, ready: readiness.ready, checks: readiness.checks });
  const app = buildServer(gw, token === undefined ? {} : { token });
  await app.listen({ host, port });
  log("listening", { host, port, chainId: net.chainId });
  // follow new pools: the scan resumes from the saved index every minute
  setInterval(() => {
    gw.refreshPools().catch((error: unknown) =>
      log("pool-scan-failed", { error: error instanceof Error ? error.message : String(error) }),
    );
  }, 60_000).unref();
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    log("fatal", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
