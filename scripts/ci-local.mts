/**
 * `pnpm ci:local`: the same steps as `.github/workflows/ci.yml`, run on this machine. The contract and Python steps
 * run once their projects exist (`contracts/foundry.toml`, `core/pyproject.toml`); until then they are reported as
 * not present, never as passed.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

interface Step {
  name: string;
  cmd: string;
  args: string[];
  cwd?: string;
  when?: string;
}

const steps: Step[] = [
  { name: "Type check", cmd: pnpm, args: ["typecheck"] },
  { name: "Lint and format", cmd: pnpm, args: ["lint"] },
  { name: "Tests", cmd: pnpm, args: ["test"] },
  {
    // reads and quotes against HSK Chain mainnet and testnet, each checked against a direct eth_call at the same block
    name: "Gateway live tests",
    cmd: pnpm,
    args: ["--filter", "@daruma/gateway", "test:live"],
    when: "gateway/package.json",
  },
  {
    // the outside watcher reads the testnet deployment through the public RPC and must agree with the raw views
    name: "Watcher live read",
    cmd: pnpm,
    args: ["--filter", "@daruma/watch", "test:live"],
    when: "packages/watch/package.json",
  },
  {
    // the live card read from the testnet deployment equals the chain's own views at that block (PRD C1)
    name: "App live read",
    cmd: pnpm,
    args: ["--filter", "@daruma/app", "test:live"],
    when: "app/package.json",
  },
  { name: "App build", cmd: pnpm, args: ["--filter", "@daruma/app", "build"], when: "app/package.json" },
  { name: "Contract format", cmd: "forge", args: ["fmt", "--check"], cwd: "contracts", when: "contracts/foundry.toml" },
  {
    // --sizes fails the build when any contract is over the 24,576-byte limit the chain enforces (EIP-170)
    name: "Contract build, no warnings, every contract deployable",
    cmd: "forge",
    args: ["build", "--force", "--deny", "warnings", "--sizes"],
    cwd: "contracts",
    when: "contracts/foundry.toml",
  },
  { name: "Contract tests", cmd: "forge", args: ["test"], cwd: "contracts", when: "contracts/foundry.toml" },
  {
    // the transaction engine against local forks of HSK Chain with the real contracts: every crash point and RPC fault
    name: "Engine fault-injection tests",
    cmd: pnpm,
    args: ["--filter", "@daruma/gateway", "test:engine"],
    when: "gateway/package.json",
  },
  {
    // PRD P11: the listed tokens bought, passed on and sold on forks of HSK Chain; hostile tokens refused
    name: "Token safety fork tests",
    cmd: pnpm,
    args: ["--filter", "@daruma/gateway", "test:sim"],
    when: "gateway/package.json",
  },
  {
    // the gateway's copy of the contracts' ABIs must equal what forge just built
    name: "ABIs in sync",
    cmd: pnpm,
    args: ["-s", "abis", "--check"],
    when: "gateway/package.json",
  },
  {
    name: "Python lint",
    cmd: "uv",
    args: ["run", "--frozen", "ruff", "check", "."],
    cwd: "core",
    when: "core/pyproject.toml",
  },
  { name: "Python types", cmd: "uv", args: ["run", "--frozen", "mypy", "."], cwd: "core", when: "core/pyproject.toml" },
  {
    name: "Python tests",
    cmd: "uv",
    args: ["run", "--frozen", "pytest", "-q"],
    cwd: "core",
    when: "core/pyproject.toml",
  },
  { name: "Claims", cmd: pnpm, args: ["claims:check"] },
  {
    // PRD V12: every command published on a screen or in a document is known, and runs as written on the committed
    // evidence (the twin, the spread watch, the record's replay, the deployment check)
    name: "Published commands",
    cmd: pnpm,
    args: ["commands:check"],
    when: "core/pyproject.toml",
  },
  { name: "Secrets scan", cmd: pnpm, args: ["secrets:scan"] },
];

let failed = 0;
for (const s of steps) {
  if (s.when && !existsSync(join(root, s.when))) {
    console.log(`NOT PRESENT  ${s.name} (${s.when} does not exist yet)`);
    continue;
  }
  const started = Date.now();
  const r = spawnSync(s.cmd, s.args, {
    cwd: join(root, s.cwd ?? ""),
    encoding: "utf8",
    // pnpm is a .cmd script on Windows, which only a shell can start; its arguments here are fixed strings
    shell: s.cmd.endsWith(".cmd"),
  });
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${s.name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  if (!ok) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split(/\r?\n/).slice(-25).join("\n"));
}
console.log(failed ? `\n${failed} step(s) failed` : "\nAll present steps passed");
process.exit(failed ? 1 : 0);
