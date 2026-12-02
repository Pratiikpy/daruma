/**
 * `pnpm claims:check`: every row of docs/claims.md has a check, and each row passes on its own evidence: an automatic
 * check against HSK Chain, its test run in its own package, a README fact recomputed from its source, or stated
 * evidence for a manual row. The README in each language may hold no number that is not a checked fact.
 *
 *   pnpm claims:check [--only id,id]
 */

import { type RunDeps, runTest } from "./lib/claimsRun.mts";
import { markedFacts, uncheckedNumbers } from "./lib/readmeFacts.mts";
import { countTests, type Counts, type Kind } from "./lib/testCount.mts";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAINNET = "https://mainnet.hsk.xyz";
const TESTNET = "https://testnet.hsk.xyz";
const READMES = ["README.md", "README.ko.md"];

type Check = () => Promise<string>;
const fail = (why: string): never => {
  throw new Error(why);
};
const expect = (ok: boolean, why: string) => ok || fail(why);

/** One JSON-RPC read, retried once: the public endpoint is the only one (research probe P7). */
async function rpc(url: string, method: string, params: unknown[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json()) as { result?: string; error?: { message: string } };
      if (body.error) return fail(`${method}: ${body.error.message}`);
      return body.result ?? fail(`${method}: no result`);
    } catch (e) {
      if (attempt >= 1) throw e;
    }
  }
}
const word = (hex: string, i = 0) => `0x${hex.slice(2 + i * 64 + 24, 2 + (i + 1) * 64)}`.toLowerCase();

/** HSKSwap's contracts as the official SDK names them (research/hsk/HSK_FACTS.md). */
const HSKSWAP = {
  177: {
    rpc: MAINNET,
    router: "0x2c16f75b95cf1390c328ab70e2cee7f4b80bd8f3",
    factory: "0x972ca9d1662f5e029cd18327d29026532e84c742",
    whsk: "0xb210d2120d57b758ee163cffb43e73728c471cf1",
  },
  133: {
    rpc: TESTNET,
    router: "0xa6914e66690c6794244b5f66a09eaebf66254237",
    factory: "0x2dc2c21d1049f786c535bf9d45f999db5474f3a0",
    whsk: "0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6",
  },
} as const;

const AUTO: Record<string, Check> = {
  "hskswap-wiring": async () => {
    for (const [id, net] of Object.entries(HSKSWAP)) {
      const chain = parseInt(await rpc(net.rpc, "eth_chainId", []), 16);
      expect(chain === Number(id), `${net.rpc} answers chain ${chain}`);
      const factory = word(await rpc(net.rpc, "eth_call", [{ to: net.router, data: "0xc45a0155" }, "latest"]));
      const weth = word(await rpc(net.rpc, "eth_call", [{ to: net.router, data: "0x4aa4a4fc" }, "latest"]));
      expect(factory === net.factory, `chain ${id}: router's factory is ${factory}`);
      expect(weth === net.whsk, `chain ${id}: router's WETH9 is ${weth}`);
    }
    return "on 177 and 133 the SwapRouter02 points at the HSKSwap factory and at WHSK";
  },
  // the README's finding, read from the committed twin (which `pnpm commands:check` recomputes from the raw frames)
  "twin-verdict": async () => {
    const rows = twin().rows;
    const hsk = rows.filter((r) => r.hypothesis === "below-world-hsk");
    expect(hsk.length > 0, "the twin holds no below-world-hsk row");
    const losing = hsk.filter((r) => r.signals > 0 && Number(r.ungoverned.profit) < 0);
    expect(losing.length === hsk.length, `the idea did not lose at every setting (${losing.length} of ${hsk.length})`);
    const better = hsk.filter((r) => Number(r.governed.profit) >= Number(r.ungoverned.profit));
    expect(better.length === hsk.length, "the gates lost more than the ungoverned idea at some setting");
    const others = rows.filter((r) => r.hypothesis === "below-world-eth" || r.hypothesis === "below-world-btc");
    expect(others.length > 0 && others.every((r) => r.signals === 0), "the ETH or BTC idea fired");
    return `the HSK idea lost at all ${hsk.length} settings, the gates lost less at each; ETH and BTC never fired`;
  },
  // the README's spread-watch sentence, read from the committed view (which `commands:check` rebuilds)
  "spread-stale": async () => {
    // the view is built from the committed frames (see spread() below)
    const v = spread();
    expect(v.rows.length > 0, "the spread view holds no pool");
    expect(
      v.rows.every((r) => r.causes.some((c) => c.startsWith("stale pool"))),
      "a pool's gap is not put down to a stale pool",
    );
    expect(
      v.rows.every((r) => r.action === "stand down" || r.action === "watch"),
      "the agent would have traded a pool in this frame",
    );
    return `${v.rows.length} pools, every gap from a stale pool, none traded`;
  },
  "testnet-only": async () => {
    const dir = join(root, "deployments");
    expect(existsSync(join(dir, "133.json")), "no testnet deployment is recorded");
    expect(!existsSync(join(dir, "177.json")), "a mainnet deployment is recorded: the README's status is out of date");
    const m = manifest(133);
    const links = Object.keys(m.sources?.links ?? {});
    if (m.sources?.state === "verified") return `testnet only, ${links.length} contracts and libraries source-verified`;
    // F7c: the testnet explorer refuses the vault's and its libraries' 300 KB upload, so only the book and the feed are
    // verified there; the README says so, and the manifest names what is pending and why
    for (const n of ["DecisionBook", "ReferenceFeed"])
      expect(
        links.some((k) => k.endsWith(`:${n}`)),
        `${n}'s source is not linked on the explorer`,
      );
    expect(
      !links.some((k) => k.endsWith(":MandateVault")),
      "the vault's source is now verified: the README still says it is not",
    );
    expect(typeof m.sources?.pending === "string", "the manifest does not say which sources are pending and why");
    return `testnet only; ${links.length} sources on the explorer, the vault and its libraries pending`;
  },
  deployments: async () => {
    const dir = join(root, "deployments");
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^(133|177)\.json$/.test(f)) : [];
    if (files.length === 0) return "no deployment is recorded yet";
    const r = spawnSync(
      "uv",
      ["run", "--frozen", "python", "-m", "daruma_core.deploy.check", ...files.map((f) => join(dir, f))],
      { cwd: join(root, "core"), encoding: "utf8", timeout: 600_000 },
    );
    if (r.status !== 0) throw new Error(`deployment check failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim().replace(/\s+/g, " ");
  },
};

interface Manifest {
  contracts: Record<string, string>;
  sources?: {
    state: string;
    links?: Record<string, string>;
    pending?: string;
  };
}
const manifest = (chain: number): Manifest =>
  JSON.parse(readFileSync(join(root, "deployments", `${chain}.json`), "utf8")) as Manifest;
const contract = (chain: number, name: string): string =>
  manifest(chain).contracts[name]?.toLowerCase() ?? fail(`the chain ${chain} manifest records no ${name}`);

/** The tests by kind, listed by each runner once per check (scripts/lib/testCount.mts). */
let counted: Counts | null = null;
function tests(kind: Kind | "total"): string {
  counted ??= countTests({
    root,
    read: (path) => readFileSync(path, "utf8"),
    run: (cmd, args, cwd) => {
      // vitest is installed once, at the root; run by Node itself, as a `.cmd` shim cannot start without a shell
      const [file, rest] =
        cmd === "npx"
          ? [process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), ...args.slice(1)]]
          : [cmd, args];
      const r = spawnSync(file, rest, { cwd, encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} in ${cwd} failed: ${(r.stderr ?? "").slice(-400)}`);
      return r.stdout;
    },
  });
  return counted[kind].toLocaleString("en-US");
}

/** The proof page's twin (`evidence/view/twin.json`), which `pnpm commands:check` recomputes from the raw frames. */
interface TwinRow {
  hypothesis: string;
  thresholdBps: number;
  holdS: number;
  signals: number;
  ungoverned: { trades: number; profit: string };
  governed: { trades: number; profit: string };
}
const twin = () =>
  JSON.parse(readFileSync(join(root, "evidence/view/twin.json"), "utf8")) as {
    frames: number;
    hours: number;
    rows: TwinRow[];
  };
/** The setting the README describes: the hypothesis's tightest, 25 bp held 5 minutes. */
const twinRow = (): TwinRow => {
  const r = twin().rows.find((x) => x.hypothesis === "below-world-hsk" && x.thresholdBps === 25 && x.holdS === 300);
  if (!r) throw new Error("the twin has no below-world-hsk row at 25 bp and 300 s");
  return r;
};
/** A loss in USDT, to the cent, as a positive number. */
const loss = (profit: string): string => {
  const v = Number(profit);
  if (!(v < 0)) throw new Error(`expected a loss, found ${profit}`);
  return (-v).toFixed(2);
};
/**
 * The spread watch's view of the latest committed frame. `evidence/view/spread.json` is the recorder's working copy and
 * is not committed, so the view is rebuilt from the committed frames by the recorder's own code, in a scratch copy, as
 * `pnpm commands:check` does.
 */
interface SpreadView {
  block: number;
  atMs: number;
  rows: { action: string; causes: string[] }[];
  arb: { best: { gross: number }; gasQuote: number };
}
let builtSpread: SpreadView | null = null;
function spread(): SpreadView {
  if (builtSpread) return builtSpread;
  const scratch = mkdtempSync(join(tmpdir(), "daruma-claims-spread-"));
  try {
    cpSync(join(root, "evidence", "raw"), join(scratch, "raw"), { recursive: true });
    cpSync(join(root, "evidence", "registry"), join(scratch, "registry"), { recursive: true });
    const r = spawnSync(
      "uv",
      ["run", "--frozen", "python", "-m", "daruma_core.evidence", "view", "--out", join(scratch, "raw")],
      { cwd: join(root, "core"), encoding: "utf8", timeout: 10 * 60_000 },
    );
    if (r.status !== 0) throw new Error(`the spread view could not be built: ${(r.stderr || r.stdout).trim()}`);
    builtSpread = JSON.parse(readFileSync(join(scratch, "view", "spread.json"), "utf8")) as SpreadView;
    return builtSpread;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
/** USDT has six decimals on HSK Chain (research/hsk/HSK_FACTS.md); the spread view keeps quote units. */
const usdt = (units: number): string => (units / 1e6).toFixed(6);

/**
 * F9: what a decision costs at mainnet's prices, recomputed at the block `evidence/gas/mainnet-177.json` names by the
 * core's own command (the block's base fee and the WHSK/USDT pool's price there, both served again by any archive
 * node), over the cycle measured on a fork (`evidence/gas/fork-133.json`).
 */
interface GasPrice {
  block: number;
  measuredUnits: number;
  measuredFeeQuote: string;
  pricedUnits: number;
  pricedFeeQuote: string;
  smallestBuyQuote: string;
  quoteDecimals: number;
}
let gasPriced: GasPrice | null = null;
function gasPrice(): GasPrice {
  if (gasPriced) return gasPriced;
  const at = JSON.parse(readFileSync(join(root, "evidence", "gas", "mainnet-177.json"), "utf8")) as GasPrice & {
    pool: string;
  };
  const r = spawnSync(
    "uv",
    ["run", "--frozen", "python", "-m", "daruma_core.analysis", "gas-price", "--rpc", MAINNET, "--pool", at.pool,
     "--block", String(at.block)], // prettier-ignore
    { cwd: join(root, "core"), encoding: "utf8", timeout: 5 * 60_000 },
  );
  if (r.status !== 0) throw new Error(`the gas price could not be recomputed: ${(r.stderr || r.stdout).trim()}`);
  gasPriced = JSON.parse(r.stdout) as GasPrice;
  return gasPriced;
}
const units = (n: number): string => n.toLocaleString("en-US");
const quoteAt = (raw: string, decimals: number, places: number): string =>
  (Number(raw) / 10 ** decimals).toFixed(places);

/** Each README fact, recomputed from its source. */
const FACTS: Record<string, () => Promise<string>> = {
  "twin-frames": async () => String(twin().frames),
  "twin-hours": async () => twin().hours.toFixed(1),
  "twin-hsk-settings": async () => String(twin().rows.filter((r) => r.hypothesis === "below-world-hsk").length),
  "twin-ungoverned-trades": async () => String(twinRow().ungoverned.trades),
  "twin-ungoverned-loss": async () => loss(twinRow().ungoverned.profit),
  "twin-governed-trades": async () => String(twinRow().governed.trades),
  "twin-governed-loss": async () => loss(twinRow().governed.profit),
  "spread-block": async () => spread().block.toLocaleString("en-US"),
  "spread-arb-gross": async () => usdt(spread().arb.best.gross),
  "spread-arb-gas": async () => usdt(spread().arb.gasQuote),
  "gas-cycle-measured": async () => units(gasPrice().measuredUnits),
  "gas-cycle-priced": async () => units(gasPrice().pricedUnits),
  "gas-mainnet-block": async () => units(gasPrice().block),
  "gas-mainnet-fee": async () => quoteAt(gasPrice().measuredFeeQuote, gasPrice().quoteDecimals, 3),
  "gas-smallest-buy": async () => quoteAt(gasPrice().smallestBuyQuote, gasPrice().quoteDecimals, 2),
  "tests-unit": async () => tests("unit"),
  "tests-property": async () => tests("property"),
  "tests-invariant": async () => tests("invariant"),
  "tests-fork": async () => tests("fork"),
  "tests-fault": async () => tests("fault"),
  "tests-live": async () => tests("live"),
  "tests-total": async () => tests("total"),
  // the addresses come from the testnet manifest, which auto:deployments checks against the chain
  "testnet-vault": async () => contract(133, "vault"),
  "testnet-book": async () => contract(133, "book"),
  "testnet-feed": async () => contract(133, "feed"),
  "chain-mainnet": async () => String(parseInt(await rpc(MAINNET, "eth_chainId", []), 16)),
  "chain-testnet": async () => String(parseInt(await rpc(TESTNET, "eth_chainId", []), 16)),
  // the anvil the fork tests and paper mode require, as the core's launcher checks it; CI must install that version
  "anvil-min": async () => {
    const launch = readFileSync(join(root, "core/src/daruma_core/paper/launch.py"), "utf8");
    const m = /^ANVIL_MIN = \((\d+), (\d+), (\d+)\)/m.exec(launch);
    if (m === null) throw new Error("ANVIL_MIN not found in the paper launcher");
    const v = `${m[1]}.${m[2]}.${m[3]}`;
    if (!readFileSync(join(root, ".github/workflows/ci.yml"), "utf8").includes(`/v${v}/foundry_v${v}_linux_amd64`))
      throw new Error(`CI does not install anvil ${v}`);
    return v;
  },
  "forge-ci": async () => {
    const m = /foundry-toolchain@[0-9a-f]+[^\n]*\n\s+with:\n\s+version: v(\d+\.\d+\.\d+)/.exec(
      readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
    );
    if (m === null) throw new Error("the toolchain's version is not pinned in CI");
    return m[1] ?? "";
  },
  "openzeppelin-version": async () =>
    (
      JSON.parse(readFileSync(join(root, "contracts/lib/openzeppelin-contracts/package.json"), "utf8")) as {
        version: string;
      }
    ).version,
  "v4core-version": async () => {
    const r = spawnSync("git", ["describe", "--tags", "--exact-match"], {
      cwd: join(root, "contracts/lib/v4-core"),
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(`v4-core is not pinned at a release tag: ${r.stderr.trim()}`);
    return r.stdout.trim().replace(/^v/, "");
  },
};

// the sheet
interface Row {
  id: string;
  check: string;
}
const sheet = readFileSync(join(root, "docs/claims.md"), "utf8");
const rows: Row[] = sheet
  .split(/\r?\n/)
  .filter((l) => /^\| [a-z0-9-]+ \|/.test(l))
  .map((l) => l.split("|").map((c) => c.trim()))
  .map((c) => ({ id: c[1] ?? "", check: c[4] ?? "" }));

let failed = 0;
let pending = 0;
const say = (ok: boolean, id: string, text: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${id.padEnd(22)} ${text}`);
};

/** The machine, for the row runner. */
const runDeps: RunDeps = {
  root: root.replace(/\\/g, "/"),
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, "utf8"),
  spawn: (cmd, args, cwd) => {
    // no shell: arguments are passed as they are, never re-parsed (paths with spaces stay whole)
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 20 * 60_000 });
    return { status: r.status, stdout: r.stdout ?? "" };
  },
  hasPackage: (dir) => existsSync(join(dir, "package.json")),
};

const onlyArg = process.argv.indexOf("--only");
const only = onlyArg >= 0 ? new Set((process.argv[onlyArg + 1] ?? "").split(",").filter(Boolean)) : null;

// 1. the rows
const seen = new Set<string>();
for (const r of rows.filter((x) => !only || only.has(x.id))) {
  if (seen.has(r.id)) say(false, r.id, "the id is used twice");
  seen.add(r.id);
  const [kind, ...rest] = r.check.split(":");
  const arg = rest.join(":").trim();
  if (kind === "auto") {
    const check = AUTO[arg];
    if (!check) {
      say(false, r.id, `no automatic check named ${arg}`);
      continue;
    }
    try {
      say(true, r.id, await check());
    } catch (e) {
      say(false, r.id, e instanceof Error ? e.message : String(e));
    }
  } else if (kind === "test") {
    const t = runTest(arg, runDeps);
    if (t === "pending") {
      pending++;
      console.log(`PENDING  ${r.id.padEnd(22)} browser spec ${arg}: not proven by a completed CI run on main yet`);
    } else say(t.ok, r.id, `test ${arg}: ${t.why}`);
  } else if (kind === "facts") say(!!FACTS[arg], r.id, FACTS[arg] ? `README fact ${arg}` : `no fact named ${arg}`);
  else if (kind === "manual")
    say(arg.length > 20, r.id, arg.length > 20 ? "manual, evidence stated" : "manual with no evidence");
  else say(false, r.id, `no check: "${r.check}"`);
}

// 2. the READMEs: every marked fact recomputes to its value, and no number stands outside a marker
if (!only) {
  for (const file of READMEs()) {
    const text = readFileSync(join(root, file), "utf8");
    for (const f of markedFacts(text)) {
      const compute = FACTS[f.id];
      if (!compute) {
        say(false, `${file}:${f.id}`, "a marked fact with no source");
        continue;
      }
      try {
        const actual = await compute();
        say(
          actual === f.value,
          `${file}:${f.id}`,
          actual === f.value ? actual : `says ${f.value}, source says ${actual}`,
        );
      } catch (e) {
        say(false, `${file}:${f.id}`, e instanceof Error ? e.message : String(e));
      }
    }
    const loose = uncheckedNumbers(text);
    say(
      !loose.length,
      `${file}:numbers`,
      loose.length ? `unchecked number in: ${loose.join(" | ")}` : "every number is a checked fact",
    );
  }
  const unused = Object.keys(AUTO).filter((k) => !rows.some((r) => r.check === `auto:${k}`));
  if (unused.length) say(false, "sheet", `automatic checks no claim uses: ${unused.join(", ")}`);
}

function READMEs(): string[] {
  return READMES.filter((f) => existsSync(join(root, f)));
}

console.log(`\n${rows.length} claims, ${failed} failing${pending ? `, ${pending} pending` : ""}`);
process.exit(failed ? 1 : 0);
