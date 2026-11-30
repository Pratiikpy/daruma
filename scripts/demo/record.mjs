// The demo's recorder (F6, PRD section 13): each step of the three-minute demo recorded by script from the real
// system, the production build on HSK Chain testnet, so every frame is evidence. One clip per step, 1600x900 (the
// size the browser renders sharply), upscaled to 4K when the video is cut.
//
//   DARUMA_TESTNET_SECRETS=<folder> node scripts/demo/record.mjs <out dir> [step ...]
//
// Steps: landing, limits (the Korean change, approved by the owner's wallet and read back from the vault), attack,
// twin. The step "trade" (a real purchase from the record) waits on the first testnet swap, and "verify" (the record
// checked in the browser, then a tampered byte) on a signed record being served: neither is staged.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CURSOR_INIT, naturalClick, naturalHover, naturalType, sleep, smoothScroll } from "./motion.mjs";
import { APP_URL, secrets, start } from "./testnet.mjs";
import { account, PROVIDER, pub, secret, walletFor } from "./wallet.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const ROOT = join(import.meta.dirname, "..", "..");
const OUT = process.argv[2];
const ONLY = new Set(process.argv.slice(3));
const SIZE = { width: 1600, height: 900 };
const VAULT = JSON.parse(readFileSync(join(ROOT, "deployments", "133.json"), "utf8")).contracts.vault;
const M =
  "(uint64 version,uint64 expiry,uint128 maxTradeQuote,uint128 dailyNotionalQuote,uint128 dailyCostQuote,uint16 maxTradesPerDay,uint32 cooldown,uint16 maxAssetBps,uint16 minCashBps,uint16 maxSlippageBps,uint16 maxSpotTwapBps,uint16 maxRefDevBps,uint16 maxImpactBps,uint16 dailyLossBps,uint16 minTradeProbBps,uint16 stopLossBps,uint16 trailingBps,uint32 maxHolding,uint16 takeProfitBps,uint16 exitSlipBps,uint32 twapWindow,uint32 heartbeatTimeout,bool closeOnHalt)";
const viem = require(join(ROOT, "app", "node_modules", "viem"));
const ABI = viem.parseAbi([`function currentMandate() view returns (${M})`]);
const mandate = () => pub.readContract({ address: VAULT, abi: ABI, functionName: "currentMandate" });
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

mkdirSync(OUT, { recursive: true });
// earlier runs' steps are kept: a step recorded again replaces only its own entry
const reportFile = join(OUT, "report.json");
const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : { steps: {} };
const stop = await start();
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});

/** One step, one clip: a context recording at the native size, the cursor drawn, console errors kept. */
async function step(name, lang, fn, wallet = null) {
  if (ONLY.size && !ONLY.has(name)) return;
  const ctx = await browser.newContext({
    viewport: SIZE,
    deviceScaleFactor: 1,
    recordVideo: { dir: join(OUT, "raw"), size: SIZE },
  });
  await ctx.addCookies([
    { name: "daruma_lang", value: lang, url: APP_URL },
    { name: "daruma_theme", value: "charm", url: APP_URL },
  ]);
  await ctx.addInitScript(CURSOR_INIT);
  const p = await ctx.newPage();
  const errors = [];
  p.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
  p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const calls = [];
  if (wallet) {
    await p.exposeFunction("__wallet", walletFor(wallet, calls, VAULT));
    await p.addInitScript(PROVIDER);
  }
  let facts = {};
  try {
    facts = (await fn(p)) ?? {};
  } catch (e) {
    facts = { fault: String(e).slice(0, 300) };
  }
  await ctx.close();
  // each step's clip under its own name, so the cut finds it and a step can be recorded again on its own
  const video = join(OUT, "clips", `${name}.webm`);
  mkdirSync(join(OUT, "clips"), { recursive: true });
  copyFileSync(await p.video().path(), video);
  report.steps[name] = { video, errors, walletCalls: calls, ...facts };
  console.log(name, JSON.stringify({ errors: errors.length, ...facts }).slice(0, 400));
}

try {
  // 1. what it is: the landing page, the live card moving with each block
  await step("landing", "en", async (p) => {
    await p.goto(`${APP_URL}/`, { waitUntil: "load" });
    await sleep(4_000);
    await naturalHover(p, p.locator("#landing-title"), 2_500);
    await smoothScroll(p, 760, 3_000);
    await sleep(6_000);
    const block = await p.locator(".live-card .live-head").first().textContent();
    return { liveHead: block?.replace(/\s+/g, " ").trim() };
  });

  // 2. a limit set in Korean words: proposed, approved by the owner's wallet, read back from the vault
  const owner = account(secret(join(secrets(), "testnet-deployer.env"), "TESTNET_DEPLOYER_KEY"));
  await step(
    "limits",
    "ko",
    async (p) => {
      const before = await mandate();
      writeFileSync(join(OUT, `mandate-before-${Date.now()}.json`), JSON.stringify(plain(before), null, 1));
      await p.goto(`${APP_URL}/chat`, { waitUntil: "load" });
      await sleep(3_000);
      // the motion library clicks where an element is on screen, so the composer is brought into view first
      await p.getByRole("combobox").scrollIntoViewIfNeeded();
      await sleep(800);
      await naturalType(p, p.getByRole("combobox"), "리스크를 절반으로 줄이고 BTC는 그만 사");
      await p.keyboard.press("Enter");
      await p.waitForSelector("article.proposal", { timeout: 60_000 });
      await sleep(3_000);
      const card = (await p.locator("article.proposal").first().innerText()).replace(/\s+/g, " ");
      await p.locator("article.proposal .primary").first().scrollIntoViewIfNeeded();
      await sleep(1_500);
      await naturalClick(p, p.locator("article.proposal .primary").first());
      await p.waitForSelector(".phase.done, .phase.failed", { timeout: 240_000 });
      const outcome = (await p.locator(".phase").last().innerText()).replace(/\s+/g, " ");
      await sleep(4_000);
      await p.evaluate(() => window.scrollTo(0, 0));
      await sleep(4_000);
      const after = await mandate();
      return {
        card: card.slice(0, 300),
        outcome,
        before: { version: String(before.version), maxTrade: String(before.maxTradeQuote) },
        after: { version: String(after.version), maxTrade: String(after.maxTradeQuote) },
        chainChanged: after.version > before.version,
      };
    },
    owner,
  );

  // 4. try to break it: an oversized trade asked of the real vault at the latest block, refused with its gate
  await step("attack", "en", async (p) => {
    await p.goto(`${APP_URL}/proof`, { waitUntil: "load" });
    await sleep(3_000);
    const panel = p.locator(".card.attack");
    await panel.scrollIntoViewIfNeeded();
    await sleep(1_500);
    await naturalClick(p, panel.getByRole("button", { name: /Trade 50,000 USDT at once/ }));
    await p.waitForSelector(".card.attack .attack-result", { timeout: 60_000 });
    await sleep(5_000);
    return { result: (await p.locator(".card.attack .attack-result").first().innerText()).replace(/\s+/g, " ") };
  });

  // 5. governed against ungoverned, and how small this venue is
  await step("twin", "en", async (p) => {
    await p.goto(`${APP_URL}/proof`, { waitUntil: "load" });
    await sleep(3_000);
    const twin = p.locator(".card.twin");
    await twin.scrollIntoViewIfNeeded();
    await sleep(8_000);
    return { twin: (await twin.innerText()).replace(/\s+/g, " ").slice(0, 300) };
  });
} finally {
  await browser.close();
  stop();
  writeFileSync(reportFile, JSON.stringify(report, null, 1));
}
