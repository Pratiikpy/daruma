// The demo's services (F6): the gateway and the app's production build, both on HSK Chain testnet's deployment,
// configured as the paper launcher configures them (`core/src/daruma_core/paper/launch.py`, `configs`), with the
// testnet keys read from a folder outside the repository: `DARUMA_TESTNET_SECRETS`, which must be set.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secret } from "./wallet.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
export const APP_PORT = 3_340;
const GATEWAY_PORT = 15_891;
export const APP_URL = `http://127.0.0.1:${APP_PORT}`;
const RPC = "https://testnet.hsk.xyz";

export function secrets() {
  const dir = process.env.DARUMA_TESTNET_SECRETS;
  if (!dir) throw new Error("set DARUMA_TESTNET_SECRETS to the folder holding the testnet key files");
  return dir;
}

const manifest = () => JSON.parse(readFileSync(join(ROOT, "deployments", "133.json"), "utf8"));

async function waitFor(url, headers, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { headers });
      if (r.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${url} was not ready in ${ms / 1000} s`);
}

function kill(proc) {
  if (proc && proc.exitCode === null)
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
}

/** Start the gateway and the app; returns the stop. */
export async function start() {
  const s = secrets();
  const m = manifest();
  const c = m.contracts;
  const run = mkdtempSync(join(tmpdir(), "daruma-demo-"));
  const token = secret(join(s, "testnet-gateway-token.env"), "GATEWAY_TOKEN");
  const relay = secret(join(s, "testnet-gateway-relay-token.env"), "GATEWAY_RELAY_TOKEN");
  const gatewayEnv = {
    ...process.env,
    GATEWAY_CHAIN_ID: "133",
    GATEWAY_RPC_URL: RPC,
    GATEWAY_PORT: String(GATEWAY_PORT),
    GATEWAY_TOKEN: token,
    GATEWAY_RELAY_TOKEN: relay,
    GATEWAY_VAULT: c.vault,
    GATEWAY_BOOK: c.book,
    GATEWAY_FEED: c.feed,
    GATEWAY_AGENT_KEY_FILE: join(s, "testnet-gateway-agent.env"),
    GATEWAY_APPROVAL_KEY_FILE: join(s, "testnet-approval-kernel.env"),
    GATEWAY_KEEPER_KEY_FILE: join(s, "testnet-gateway-keeper.env"),
    GATEWAY_KEEPER_APPROVAL_KEY_FILE: join(s, "testnet-approval-keeper.env"),
    GATEWAY_JOURNAL: join(run, "journal.sqlite"),
    GATEWAY_KEEPER_JOURNAL: join(run, "keeper.sqlite"),
  };
  const tsx = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const gateway = spawn(process.execPath, [tsx, "src/main.ts"], {
    cwd: join(ROOT, "gateway"),
    env: gatewayEnv,
    stdio: "ignore",
  });
  const appEnv = {
    ...process.env,
    DARUMA_CHAIN_ID: "133",
    DARUMA_RPC_URL: RPC,
    DARUMA_VAULT: c.vault,
    DARUMA_GATEWAY_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
    DARUMA_GATEWAY_RELAY_TOKEN: relay,
    DARUMA_FROM_BLOCK: String(Math.min(...m.transactions.map((t) => Number(t.block)))),
  };
  delete appEnv.DARUMA_RECORD_DIR;
  const next = join(ROOT, "app", "node_modules", "next", "dist", "bin", "next");
  const app = spawn(process.execPath, [next, "start", "-p", String(APP_PORT)], {
    cwd: join(ROOT, "app"),
    env: appEnv,
    stdio: "ignore",
  });
  const stop = () => {
    kill(app);
    kill(gateway);
  };
  try {
    await waitFor(`http://127.0.0.1:${GATEWAY_PORT}/v1/ready`, { authorization: `Bearer ${token}` }, 300_000);
    await waitFor(`${APP_URL}/icon.svg`, {}, 120_000);
    await fetch(`${APP_URL}/api/card`).catch(() => undefined);
  } catch (e) {
    stop();
    throw e;
  }
  return stop;
}
