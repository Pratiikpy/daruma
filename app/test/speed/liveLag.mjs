// The live card within one block (F4, PRODUCT 11): the block the landing page's live card shows, read beside HSK
// Chain's own head at the same moment, every second for a minute. The app runs as built, against testnet.
//
//   node test/speed/liveLag.mjs [seconds]          (run from daruma/app, after `next build`)
import { spawn, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const APP_DIR = process.cwd();
const SECONDS = Number(process.argv[2] ?? 60);
const PORT = 3_326;
const RPC = "https://testnet.hsk.xyz";
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const env = {
  ...process.env,
  DARUMA_CHAIN_ID: "133",
  DARUMA_FROM_BLOCK: String(Math.min(...manifest.transactions.map((t) => Number(t.block)))),
};
delete env.DARUMA_RPC_URL;
const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
const app = spawn(process.execPath, [next, "start", "-p", String(PORT)], { cwd: APP_DIR, env, stdio: "ignore" });
const head = async () => {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
  });
  return Number.parseInt((await r.json()).result, 16);
};
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const lags = [];
try {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/icon.svg`)).ok) break;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  await p.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "load" });
  await p.waitForTimeout(5_000);
  for (let s = 0; s < SECONDS; s += 1) {
    const [shown, chain] = await Promise.all([
      p.evaluate(() => {
        const m = /block ([\d,]+)/.exec(document.querySelector(".live-card .live-head")?.textContent ?? "");
        return m ? Number(m[1].replace(/,/g, "")) : null;
      }),
      head().catch(() => null),
    ]);
    if (shown !== null && chain !== null) lags.push(chain - shown);
    await new Promise((r) => setTimeout(r, 1000));
  }
} finally {
  await browser.close();
  execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
}
const counts = lags.reduce((m, l) => ({ ...m, [l]: (m[l] ?? 0) + 1 }), {});
const within = lags.filter((l) => l <= 1).length;
console.log(
  `${lags.length} samples; blocks behind the chain's head: ${JSON.stringify(counts)}; within one block: ${within}`,
);
console.log(`worst ${Math.max(...lags)} blocks behind`);
