// Start the gateway for one network: verify it, load and refresh the pool index, serve HTTP on localhost.
//   GATEWAY_CHAIN_ID  133 (testnet, default) or 177 (mainnet)
//   GATEWAY_PORT      default 15888
//   GATEWAY_HOST      default 127.0.0.1; any other host needs GATEWAY_TOKEN
//   GATEWAY_TOKEN     bearer token required on every route but /v1/health, when set
//   GATEWAY_SOR       "0" to run without HSKSwap's router as a second opinion
import { fileURLToPath } from "node:url";
import { networkFor } from "./config/networks.js";
import { buildServer } from "./http/server.js";
import { Gateway } from "./service.js";

function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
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
  const gw = new Gateway(net, { indexPath, withSor: env.GATEWAY_SOR !== "0" });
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
