// The phone speed check (F4, PRD Q5): Lighthouse's mobile preset (Moto G Power, CPU slowed 4x, slow 4G) on every
// screen, three runs each, the worst kept. The app runs as built, against HSK Chain testnet.
//
//   node test/speed/lighthouse.mjs <out dir> [runs]          (run from daruma/app, after `next build`)
//
// SPEED_SCREENS ("home" for the landing page) takes part of it. SPEED_METHOD=devtools measures under real throttling.
// SPEED_LANG=ko asks for the Korean pages (Accept-Language: ko).
// SPEED_RPC_URL points the app at another RPC (a replaying proxy, so repeated runs do not load the public one).
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const APP_DIR = process.cwd();
const OUT = process.argv[2];
if (!OUT) throw new Error("usage: node test/speed/lighthouse.mjs <out dir> [runs]");
mkdirSync(OUT, { recursive: true });
const RUNS = Number(process.argv[3] ?? 3);
const PORT = 3_325;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe");
const LIGHTHOUSE = join(process.env.APPDATA, "npm", "node_modules", "lighthouse", "cli", "index.js");
/** PRODUCT 11: the first meaningful screen in under 2 s on a mid-range phone. */
const LCP_BUDGET_MS = 2_000;
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const FROM_BLOCK = String(Math.min(...manifest.transactions.map((t) => Number(t.block))));
const ALL = ["", "chat", "desk", "limits", "proof", "proof/decision/0"];
const SCREENS = process.env.SPEED_SCREENS
  ? ALL.filter((x) => process.env.SPEED_SCREENS.split(",").includes(x || "home"))
  : ALL;

const env = { ...process.env, DARUMA_CHAIN_ID: "133", DARUMA_FROM_BLOCK: FROM_BLOCK };
if (process.env.SPEED_RPC_URL) env.DARUMA_RPC_URL = process.env.SPEED_RPC_URL;
else delete env.DARUMA_RPC_URL;
const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
const app = spawn(process.execPath, [next, "start", "-p", String(PORT)], { cwd: APP_DIR, env, stdio: "ignore" });
const log = join(OUT, "speed.jsonl");
let over = 0;
try {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${BASE}/icon.svg`)).ok) break;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  // the server's first reading of the chain is made before any run, as it is for a visitor after the first
  await fetch(`${BASE}/api/card`).catch(() => undefined);
  for (const screen of SCREENS) {
    const runs = [];
    for (let run = 1; run <= RUNS; run += 1) {
      const json = join(OUT, `${screen.replace(/\//g, "_") || "home"}-${run}.json`);
      execFileSync(
        process.execPath,
        [
          LIGHTHOUSE,
          `${BASE}/${screen}`,
          "--quiet",
          "--output=json",
          `--output-path=${json}`,
          "--only-categories=performance,best-practices",
          ...(process.env.SPEED_LANG ? [`--extra-headers={"Accept-Language":"${process.env.SPEED_LANG}"}`] : []),
          ...(process.env.SPEED_METHOD ? [`--throttling-method=${process.env.SPEED_METHOD}`] : []),
          `--chrome-path=${CHROME}`,
          "--chrome-flags=--headless=new --no-first-run",
        ],
        { stdio: "ignore", timeout: 240_000 },
      );
      const r = JSON.parse(readFileSync(json, "utf8"));
      const a = r.audits;
      const ms = (id) => Math.round(a[id]?.numericValue ?? NaN);
      runs.push({
        fcp: ms("first-contentful-paint"),
        lcp: ms("largest-contentful-paint"),
        tbt: ms("total-blocking-time"),
        cls: Number((a["cumulative-layout-shift"]?.numericValue ?? NaN).toFixed(3)),
        kb: Math.round((a["total-byte-weight"]?.numericValue ?? NaN) / 1024),
        score: Math.round((r.categories.performance?.score ?? NaN) * 100),
        consoleErrors: a["errors-in-console"]?.details?.items?.length ?? 0,
        lcpElement: a["largest-contentful-paint-element"]?.details?.items?.[0]?.items?.[0]?.node?.snippet ?? null,
      });
    }
    const worst = runs.reduce((w, r) => (r.lcp > w.lcp ? r : w));
    const row = { screen: screen || "home", runs, worst };
    appendFileSync(log, `${JSON.stringify(row)}\n`);
    const bad = worst.lcp >= LCP_BUDGET_MS || runs.some((r) => r.consoleErrors > 0);
    if (bad) over += 1;
    console.log(
      `${bad ? "OVER" : "ok  "} ${row.screen}: LCP ${runs.map((r) => r.lcp).join("/")} ms, FCP ${worst.fcp}, TBT ${worst.tbt}, ` +
        `CLS ${worst.cls}, ${worst.kb} KB, score ${worst.score}, console errors ${runs.map((r) => r.consoleErrors).join("/")}`,
    );
  }
} finally {
  execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
}
writeFileSync(join(OUT, "done.txt"), `${SCREENS.length} screens; ${over} over budget\n`);
console.log(`${SCREENS.length} screens; ${over} over budget`);
