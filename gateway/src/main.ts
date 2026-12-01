// Start the gateway for one network: verify it, load and refresh the pool index, serve HTTP on localhost.
//   GATEWAY_CHAIN_ID  133 (testnet, default) or 177 (mainnet)
//   GATEWAY_RPC_URL   another node for that network (default: its public RPC); its chain id is checked at startup
//   GATEWAY_RPC_PER_SECOND, GATEWAY_RPC_BURST  the pace for a remote node (default 4 a second, bursts of 4: what
//                     the public RPC allows, HSK_FACTS); a node on this machine is not paced
//   GATEWAY_PORT      default 15888
//   GATEWAY_HOST      default 127.0.0.1; any other host needs GATEWAY_TOKEN
//   GATEWAY_TOKEN     bearer token required on every route but /v1/health, when set
//   GATEWAY_RELAY_TOKEN  a second token, for the web-facing app only: it opens relaying an owner-signed mandate to
//                     the keeper and reading relayed intents, nothing else (http/scope.ts); at least 32 characters
//                     and never equal to GATEWAY_TOKEN
//   GATEWAY_SOR       "0" to run without HSKSwap's router as a second opinion
//   GATEWAY_AGENT_KEY_FILE  a file holding AGENT_PRIVATE_KEY=0x...; with GATEWAY_VAULT and GATEWAY_BOOK it turns the
//                     transaction engine on. The key is read from the file, held in memory, and never logged.
//   GATEWAY_APPROVAL_KEY_FILE  a file holding APPROVAL_KEY=<64 hex>: the key the risk kernel signs approvals with;
//                     required with the engine. GATEWAY_TOKEN is required with the engine too.
//   GATEWAY_ARB       the vault's ArbExecutor, when one is deployed: the agent may then send arbitrages to it
//   GATEWAY_JOURNAL   the engine's journal (default data/journal-<chain id>.sqlite beside the gateway)
//   GATEWAY_KEEPER_KEY_FILE  a file holding KEEPER_PRIVATE_KEY=0x...; with GATEWAY_FEED (and the vault and book) it
//                     turns on the keeper's own engine, under /v1/keeper. It needs GATEWAY_KEEPER_APPROVAL_KEY_FILE
//                     (APPROVAL_KEY=<64 hex>, the keeper's own, never the risk kernel's) and the token.
//   GATEWAY_KEEPER_JOURNAL  the keeper engine's journal (default data/keeper-<chain id>.sqlite)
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
    wiring: {
      vault: getAddress(env.GATEWAY_VAULT.toLowerCase()),
      book: getAddress(env.GATEWAY_BOOK.toLowerCase()),
      ...(env.GATEWAY_ARB === undefined ? {} : { arb: getAddress(env.GATEWAY_ARB.toLowerCase()) }),
    },
    journalPath: env.GATEWAY_JOURNAL ?? fileURLToPath(new URL(`../data/journal-${chainId}.sqlite`, import.meta.url)),
    // each process its own owner id: a second gateway on the same host cannot take a live lease
    owner: `${hostname()}:${process.pid}:${randomUUID()}`,
    approvalKey,
  };
}

/** The keeper engine's settings from the environment, or undefined when no keeper key is configured. */
function keeperOptions(env: NodeJS.ProcessEnv, chainId: number) {
  const keyFile = env.GATEWAY_KEEPER_KEY_FILE;
  if (keyFile === undefined) return undefined;
  if (env.GATEWAY_VAULT === undefined || env.GATEWAY_BOOK === undefined || env.GATEWAY_FEED === undefined) {
    throw new Error("the keeper needs GATEWAY_VAULT, GATEWAY_BOOK and GATEWAY_FEED beside GATEWAY_KEEPER_KEY_FILE");
  }
  const approvalFile = env.GATEWAY_KEEPER_APPROVAL_KEY_FILE;
  if (approvalFile === undefined) throw new Error("the keeper needs GATEWAY_KEEPER_APPROVAL_KEY_FILE");
  const key = secretFrom(keyFile, "KEEPER_PRIVATE_KEY", /^0x[0-9a-fA-F]{64}$/);
  const approvalKey = Buffer.from(secretFrom(approvalFile, "APPROVAL_KEY", /^[0-9a-fA-F]{64}$/), "hex");
  if (env.GATEWAY_APPROVAL_KEY_FILE !== undefined) {
    const agentKey = secretFrom(env.GATEWAY_APPROVAL_KEY_FILE, "APPROVAL_KEY", /^[0-9a-fA-F]{64}$/);
    if (agentKey.toLowerCase() === approvalKey.toString("hex")) {
      throw new Error("the keeper's approval key must not be the risk kernel's: each key approves its own calls");
    }
  }
  return {
    signer: privateKeyToAccount(key as Hex),
    wiring: {
      vault: getAddress(env.GATEWAY_VAULT.toLowerCase()),
      book: getAddress(env.GATEWAY_BOOK.toLowerCase()),
      feed: getAddress(env.GATEWAY_FEED.toLowerCase()),
    },
    journalPath:
      env.GATEWAY_KEEPER_JOURNAL ?? fileURLToPath(new URL(`../data/keeper-${chainId}.sqlite`, import.meta.url)),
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
  const base = networkFor(Number(env.GATEWAY_CHAIN_ID ?? 133));
  // another node for the same network (a private one, or a local fork in a rehearsal); startup still checks its chain id
  const rpcUrl = env.GATEWAY_RPC_URL;
  if (rpcUrl !== undefined && !/^https?:\/\/\S+$/.test(rpcUrl))
    throw new Error("GATEWAY_RPC_URL must be an http(s) URL");
  const net = rpcUrl === undefined ? base : Object.freeze({ ...base, rpcUrl, wsUrl: null });
  const host = env.GATEWAY_HOST ?? "127.0.0.1";
  const port = Number(env.GATEWAY_PORT ?? 15888);
  const token = env.GATEWAY_TOKEN;
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!local && (token === undefined || token.length < 32)) {
    throw new Error("serving beyond localhost needs GATEWAY_TOKEN of at least 32 characters");
  }
  const indexPath = fileURLToPath(new URL(`../.cache/pools-${net.chainId}.json`, import.meta.url));
  const engine = engineOptions(env, net.chainId);
  const keeper = keeperOptions(env, net.chainId);
  if ((engine !== undefined || keeper !== undefined) && (token === undefined || token.length < 32)) {
    throw new Error(
      "the engine signs with the agent key: it needs GATEWAY_TOKEN of at least 32 characters, even on localhost",
    );
  }
  const gw = new Gateway(net, {
    indexPath,
    withSor: env.GATEWAY_SOR !== "0",
    ...(engine === undefined ? {} : { engine }),
    ...(keeper === undefined ? {} : { keeper }),
  });
  const readiness = await gw.start();
  log("ready", { chainId: net.chainId, ready: readiness.ready, checks: readiness.checks });
  const relayToken = env.GATEWAY_RELAY_TOKEN;
  if (relayToken !== undefined && (relayToken.length < 32 || relayToken === token || token === undefined)) {
    throw new Error(
      "GATEWAY_RELAY_TOKEN needs at least 32 characters, GATEWAY_TOKEN beside it, and must differ from it",
    );
  }
  const app = buildServer(gw, {
    ...(token === undefined ? {} : { token }),
    ...(relayToken === undefined ? {} : { relayToken }),
  });
  await app.listen({ host, port });
  log("listening", { host, port, chainId: net.chainId });
  // a clean stop closes the server and gives the keys' leases up, so a restart sends at once (a hard kill cannot:
  // the next process then waits out the lease, and its readiness says until when)
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      log("stopping", { signal });
      void app.close().finally(() => {
        gw.stop();
        process.exit(0);
      });
    });
  }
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
