// A chat reply starts within 2 s (F4, PRODUCT 11): the time from Send to the first line of the reply on screen, for
// questions the agent answers from facts, on a desktop and on a phone throttled like Lighthouse's (CPU 4x, slow 4G).
//
//   node test/speed/chatReply.mjs          (run from daruma/app, after `next build`)
import { spawn, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const APP_DIR = process.cwd();
const PORT = 3_327;
const BASE = `http://127.0.0.1:${PORT}`;
const QUESTIONS = [
  "What am I holding?",
  "What are my limits?",
  "How am I doing?",
  "Is WHSK cheap here?",
  "Why didn't you trade?",
];
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const env = {
  ...process.env,
  DARUMA_CHAIN_ID: "133",
  DARUMA_FROM_BLOCK: String(Math.min(...manifest.transactions.map((t) => Number(t.block)))),
};
delete env.DARUMA_RPC_URL;
const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
const app = spawn(process.execPath, [next, "start", "-p", String(PORT)], { cwd: APP_DIR, env, stdio: "ignore" });
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const results = [];
try {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${BASE}/icon.svg`)).ok) break;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await fetch(`${BASE}/api/card`).catch(() => undefined);
  for (const device of ["desktop", "phone"]) {
    const ctx = await browser.newContext(
      device === "phone"
        ? { viewport: { width: 412, height: 823 }, isMobile: true }
        : { viewport: { width: 1280, height: 860 } },
    );
    const p = await ctx.newPage();
    if (device === "phone") {
      const cdp = await ctx.newCDPSession(p);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 150,
        downloadThroughput: 1.6e6 / 8,
        uploadThroughput: 750e3 / 8,
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    await p.goto(`${BASE}/chat`, { waitUntil: "load" });
    await p.waitForTimeout(3_000);
    for (const q of QUESTIONS) {
      const before = await p.locator(".turn .reply .lines li").count();
      const input = p.getByRole("combobox", { name: /Ask Daruma/ });
      await input.fill(q);
      const t0 = Date.now();
      await input.press("Enter");
      let ms = null;
      try {
        await p.waitForFunction(
          (n) =>
            document.querySelectorAll(".turn .reply .lines li").length > n ||
            !!document.querySelector(".turn:last-child .phase.failed"),
          before,
          { timeout: 20_000, polling: 25 },
        );
        ms = Date.now() - t0;
      } catch {
        /* no reply in 20 s */
      }
      const failed = await p.locator(".turn:last-child .phase.failed").count();
      results.push({ device, q, ms, failed: failed > 0 });
      console.log(
        `${device} "${q}": ${ms === null ? "no reply in 20 s" : `${ms} ms`}${failed ? " (an error reply)" : ""}`,
      );
      await p.waitForTimeout(1_500);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
}
const ok = results.filter((r) => r.ms !== null && !r.failed);
const worst = Math.max(...ok.map((r) => r.ms));
console.log(
  `${ok.length} of ${results.length} replied; worst ${worst} ms; over 2 s: ${ok.filter((r) => r.ms >= 2000).length}`,
);
