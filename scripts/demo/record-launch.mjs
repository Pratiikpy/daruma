// The launch film's recorder: each scene recorded by script from the live system (the running production site on HSK
// Chain testnet, vault v2 and the agent that has been running unattended), in the Night theme, one clip per scene at
// 1600x900 (upscaled to 4K when the film is cut). Every frame is the real system; the owner's signature is real, made
// with the testnet owner's disposable key behind an injected wallet (`wallet.mjs`), and what the film says is read back
// from the chain or the record (`report.json`).
//
//   DARUMA_TESTNET_SECRETS=<folder> DARUMA_SITE=http://127.0.0.1:3300 node scripts/demo/record-launch.mjs <out dir> [scene ...]
//
// Scenes: landing, limits (a limit said in Korean, signed, applied), rule (a rule said in English, signed, filled by
// the agent, what it cost), decisions (the refusal and the trade, committed before they happened), attack (eleven
// attacks on the real vault), verify (the record checked in the browser, then a tampered byte), desk, stop.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CURSOR_INIT as CURSOR_BASE, naturalClick, naturalHover, naturalType, sleep, smoothScroll } from "./motion.mjs";
import { account, PROVIDER, pub, secret, walletFor } from "./wallet.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const ROOT = join(import.meta.dirname, "..", "..");
const OUT = process.argv[2];
const ONLY = new Set(process.argv.slice(3));
const APP_URL = (process.env.DARUMA_SITE ?? "http://127.0.0.1:3300").replace(/\/$/, "");
// the cursor and its ripple live on <html>, outside the zoomed <body>, so they are drawn where the mouse is
const CURSOR_INIT = CURSOR_BASE.replaceAll("document.body.appendChild", "document.documentElement.appendChild");
const SIZE = { width: 1600, height: 900 };
const VAULT = JSON.parse(readFileSync(join(ROOT, "deployments", "133.json"), "utf8")).contracts.vault;
const SECRETS = process.env.DARUMA_TESTNET_SECRETS;
if (!SECRETS) throw new Error("set DARUMA_TESTNET_SECRETS to the folder holding the testnet key files");
const owner = account(secret(join(SECRETS, "testnet-deployer.env"), "TESTNET_DEPLOYER_KEY"));
const viem = require(join(ROOT, "app", "node_modules", "viem"));
const MANDATE_ABI = viem.parseAbi(["function currentMandate() view returns (uint64 version, uint64 expiry, uint128 maxTradeQuote)"]);
const mandate = () => pub.readContract({ address: VAULT, abi: MANDATE_ABI, functionName: "currentMandate" }).catch(() => null);

mkdirSync(OUT, { recursive: true });
const reportFile = join(OUT, "report.json");
const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : { steps: {} };
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});

/** One scene, one clip: a context recording at the native size, the cursor drawn, console errors kept. */
async function scene(name, lang, fn, wallet = false, zoom = 1.3) {
  if (ONLY.size && !ONLY.has(name)) return;
  const ctx = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 1, recordVideo: { dir: join(OUT, "raw"), size: SIZE } });
  await ctx.addCookies([
    { name: "daruma_lang", value: lang, url: APP_URL },
    { name: "daruma_theme", value: "night", url: APP_URL },
  ]);
  await ctx.addInitScript(CURSOR_INIT);
  // a camera move in: the page is laid out for a narrower screen and drawn larger, so figures read at film size
  await ctx.addInitScript(`document.addEventListener("DOMContentLoaded", () => { document.body.style.zoom = "${zoom}"; });`);
  const p = await ctx.newPage();
  p.setDefaultNavigationTimeout(120_000);
  const errors = [];
  p.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
  p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const calls = [];
  if (wallet) {
    await p.exposeFunction("__wallet", walletFor(owner, calls, VAULT));
    await p.addInitScript(PROVIDER);
  }
  const t0 = Date.now();
  let facts = {};
  try {
    facts = (await fn(p)) ?? {};
  } catch (e) {
    facts = { fault: String(e).slice(0, 300) };
  }
  await ctx.close();
  const video = join(OUT, "clips", `${name}.webm`);
  mkdirSync(join(OUT, "clips"), { recursive: true });
  copyFileSync(await p.video().path(), video);
  report.steps[name] = { video, seconds: Math.round((Date.now() - t0) / 1000), errors, walletCalls: calls, ...facts };
  console.log(name, JSON.stringify({ seconds: report.steps[name].seconds, errors: errors.length, ...facts }).slice(0, 500));
}

const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");

try {
  // 1. what it is: the landing page, the live card moving with each block
  await scene("landing", "en", async (p) => {
    await p.goto(`${APP_URL}/`, { waitUntil: "load" });
    await sleep(4_000);
    await naturalHover(p, p.locator("#landing-title"), 2_500);
    await smoothScroll(p, 700, 3_000);
    await sleep(4_000);
    await smoothScroll(p, 800, 3_200);
    await sleep(3_500);
    await smoothScroll(p, 900, 3_200);
    await sleep(3_000);
    return { liveHead: (await p.locator(".live-card .live-head").first().textContent().catch(() => ""))?.replace(/\s+/g, " ").trim() };
  });

  // 2. a limit said in Korean words: the chat drafts it, the owner's wallet signs, the vault applies it
  await scene(
    "limits",
    "ko",
    async (p) => {
      const before = await mandate();
      await p.goto(`${APP_URL}/chat`, { waitUntil: "load" });
      await sleep(3_000);
      await p.getByRole("combobox").scrollIntoViewIfNeeded();
      await sleep(800);
      await naturalType(p, p.getByRole("combobox"), "한 번에 12 USDT보다 많이 넣지 않기");
      await p.keyboard.press("Enter");
      await p.waitForSelector("article.proposal", { timeout: 60_000 });
      await sleep(3_500);
      const card = await text(p.locator("article.proposal").first());
      await p.locator("article.proposal .primary").first().scrollIntoViewIfNeeded();
      await sleep(1_500);
      await naturalClick(p, p.locator("article.proposal .primary").first());
      await p.waitForSelector(".phase.done, .phase.failed", { timeout: 240_000 });
      const outcome = await text(p.locator(".phase").last());
      await sleep(3_500);
      await p.goto(`${APP_URL}/limits`, { waitUntil: "load" });
      await sleep(5_000);
      await smoothScroll(p, 520, 2_500);
      await sleep(3_000);
      const after = await mandate();
      return { card: card.slice(0, 260), outcome: outcome.slice(0, 200), before: before && String(before.maxTradeQuote), after: after && String(after.maxTradeQuote) };
    },
    true,
  );

  // 2b. the limits page after the change, read again once the site has seen the new block
  await scene("limitsafter", "ko", async (p) => {
    await p.goto(`${APP_URL}/limits`, { waitUntil: "load" });
    await sleep(22_000);
    await smoothScroll(p, 420, 2_500);
    await sleep(4_000);
    return { head: (await text(p.locator("main").first())).slice(0, 260) };
  });

  // 3. a rule said in English: signed and kept; then what the rule the agent filled really cost; then this one cancelled
  await scene(
    "rule",
    "en",
    async (p) => {
      await p.goto(`${APP_URL}/chat`, { waitUntil: "load" });
      await sleep(3_000);
      await p.getByRole("combobox").scrollIntoViewIfNeeded();
      await sleep(800);
      await naturalType(p, p.getByRole("combobox"), "buy 1 USDT of WHSK under 72");
      await p.keyboard.press("Enter");
      await p.waitForSelector("article.rule-card", { timeout: 60_000 });
      await sleep(3_500);
      const card = await text(p.locator("article.rule-card").last());
      const sign = p.locator("article.rule-card").last().getByRole("button", { name: /Sign this rule|이 규칙에 서명/ });
      await sign.scrollIntoViewIfNeeded();
      await sleep(1_500);
      await naturalClick(p, sign);
      await p.waitForSelector(".phase.done, .phase.failed", { timeout: 120_000 });
      const kept = await text(p.locator(".phase").last());
      await sleep(3_000);
      await p.goto(`${APP_URL}/limits`, { waitUntil: "load" });
      await sleep(4_000);
      const list = p.locator(".rule-list");
      await list.scrollIntoViewIfNeeded();
      await sleep(2_500);
      // the rule the agent filled: open what it cost
      const filled = p.locator(".rule-item.state-filled").first();
      await filled.scrollIntoViewIfNeeded();
      await sleep(1_500);
      await naturalClick(p, filled.locator(".rule-cost summary"));
      await filled.locator(".rule-cost dl").waitFor({ timeout: 90_000 });
      await sleep(2_000);
      await filled.locator(".rule-cost").scrollIntoViewIfNeeded();
      await sleep(8_000);
      const cost = await text(filled.locator(".rule-cost"));
      const words = await text(filled.locator(".rule-words"));
      // this rule: cancelled by the owner's signature, any time
      const active = p.locator(".rule-item.state-active, .rule-item.state-waiting").first();
      await active.scrollIntoViewIfNeeded();
      await sleep(1_800);
      await naturalClick(p, active.getByRole("button", { name: /Cancel this rule|이 규칙 취소/ }));
      await p.waitForSelector(".phase.done", { timeout: 120_000 });
      const cancelled = await text(p.locator(".phase.done").last());
      await sleep(4_000);
      return { card: card.slice(0, 200), kept: kept.slice(0, 160), filled: words.slice(0, 200), cost: cost.slice(0, 700), cancelled: cancelled.slice(0, 140) };
    },
    true,
  );

  // 3b. ask it anything: every line of the answer names where it came from
  await scene("ask", "en", async (p) => {
    await p.goto(`${APP_URL}/chat`, { waitUntil: "load" });
    await sleep(3_500);
    await p.getByRole("combobox").scrollIntoViewIfNeeded();
    await sleep(600);
    await naturalType(p, p.getByRole("combobox"), "Why didn't you trade?");
    await p.keyboard.press("Enter");
    await p.locator(".turn .reply .lines li").first().waitFor({ timeout: 120_000 });
    await sleep(2_500);
    const turn = p.locator(".turn").last();
    await turn.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await sleep(6_500);
    await smoothScroll(p, 260, 2_000);
    await sleep(3_500);
    return { answer: (await text(turn.locator(".reply"))).slice(0, 700) };
  });

  // 4. the decisions: committed before they happened, a trade and a refusal, the odds measured not set
  await scene("decisions", "en", async (p) => {
    await p.goto(`${APP_URL}/proof`, { waitUntil: "load" });
    await sleep(6_500);
    const stats = await text(p.locator(".proof-tiles").first()).catch(() => "");
    await p.goto(`${APP_URL}/proof/decision/4`, { waitUntil: "load" });
    await sleep(4_500);
    await smoothScroll(p, 380, 3_000);
    await sleep(7_000);
    const refusal = await text(p.locator("main").first());
    await p.goto(`${APP_URL}/proof/decision/3`, { waitUntil: "load" });
    await sleep(4_000);
    await smoothScroll(p, 380, 3_000);
    await sleep(5_000);
    return {
      stats: stats.slice(0, 300),
      refusal: refusal.slice(0, 500),
      refusalTail: refusal.slice(-400),
      odds: /stated probability of (\d+(?:\.\d+)?)%/.exec(refusal)?.[1] ?? null,
    };
  });

  // 5. try to break it: eleven attacks on the real vault, each refused with its reason
  await scene("attack", "en", async (p) => {
    await p.goto(`${APP_URL}/proof`, { waitUntil: "load" });
    await sleep(3_000);
    const panel = p.locator(".card.attack");
    await panel.scrollIntoViewIfNeeded();
    await sleep(1_500);
    await panel.getByLabel(/Daruma's relay/).check().catch(() => {});
    await sleep(800);
    await naturalClick(p, panel.getByRole("button", { name: /Run all eleven/ }));
    await p.waitForFunction(() => /read at block/.test(document.querySelector(".card.attack .verify-actions .dm-source")?.textContent ?? ""), null, { timeout: 180_000 });
    await sleep(2_000);
    await smoothScroll(p, 520, 4_500);
    await sleep(1_500);
    await smoothScroll(p, 520, 4_500);
    await sleep(1_500);
    await smoothScroll(p, 520, 4_500);
    await sleep(2_500);
    const rows = await p.locator(".card.attack .attack-row").allInnerTexts();
    const verdicts = rows.map((r) => (/✕ Refused/.test(r) ? "refused" : /✓ Allowed/.test(r) ? "allowed" : "unknown"));
    return { attacks: rows.length, verdicts, results: rows.map((r) => r.replace(/\s+/g, " ").slice(0, 520)) };
  });

  // 6. verify: the whole record checked in the browser, then one byte changed
  await scene(
    "verify",
    "en",
    async (p) => {
      await p.goto(`${APP_URL}/proof`, { waitUntil: "load" });
      await sleep(3_000);
      const panel = p.locator(".card.verify");
      await panel.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await sleep(2_000);
      await naturalClick(p, panel.getByRole("button", { name: /Fetch it from this site/ }));
      await sleep(2_500);
      await panel.getByLabel(/Daruma's relay/).check().catch(() => {});
      await sleep(800);
      await naturalClick(p, panel.getByRole("button", { name: /Verify in my browser/ }));
      await smoothScroll(p, 330, 1_800);
      await panel.locator(".verify-status .phase.done").waitFor({ timeout: 240_000 });
      const ok = await text(panel.locator(".verify-status"));
      await sleep(5_500);
      await smoothScroll(p, -330, 1_200);
      await naturalClick(p, panel.getByRole("button", { name: /Tamper a byte/ }));
      await smoothScroll(p, 330, 1_800);
      await panel.locator(".verify-status .phase", { hasText: /✗/ }).waitFor({ timeout: 240_000 });
      await sleep(7_000);
      const bad = await text(panel.locator(".verify-status"));
      return { verified: ok.slice(0, 260), tampered: bad.slice(0, 260) };
    },
    false,
    1.2,
  );

  // 7. the desk: positions, what the agent is doing, what it costs
  await scene("desk", "en", async (p) => {
    await p.goto(`${APP_URL}/desk`, { waitUntil: "load" });
    await sleep(6_000);
    await smoothScroll(p, 520, 3_000);
    await sleep(3_000);
    await smoothScroll(p, 560, 3_200);
    await sleep(3_000);
    await smoothScroll(p, 560, 3_200);
    await sleep(2_500);
    return { head: (await text(p.locator("main").first())).slice(0, 200) };
  });

  // 8. the owner's controls: pause, halt, stop everything, the agent's key, and the history of the limits
  await scene("stop", "en", async (p) => {
    await p.goto(`${APP_URL}/limits`, { waitUntil: "load" });
    await sleep(5_000);
    const stopping = p.locator("section.card", { hasText: /Stopping/ }).first();
    await stopping.scrollIntoViewIfNeeded();
    await sleep(2_000);
    await naturalHover(p, stopping.getByRole("button", { name: /Pause new trades/ }), 1_800);
    await naturalHover(p, stopping.getByRole("button", { name: /^Halt$/ }), 1_800);
    await sleep(1_500);
    const history = p.locator(".history").first();
    await history.scrollIntoViewIfNeeded();
    await sleep(5_000);
    return { history: (await text(history)).slice(0, 300) };
  });
} finally {
  await browser.close();
  writeFileSync(reportFile, JSON.stringify(report, null, 1));
}
