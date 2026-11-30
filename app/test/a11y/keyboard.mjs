// The keyboard-only pass (F3, PRD Q4): a visitor with no pointer goes from the landing page to a limit change and its
// proposal card, presses approve, and uses the strip's Pause and the chat's `/` commands. Every Tab stop is logged
// with whether its focus is drawn; every step is screenshotted. The app runs as built, against HSK Chain testnet.
//
//   node test/a11y/keyboard.mjs <out dir> [en|ko]          (run from daruma/app, after `next build`)
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const APP_DIR = process.cwd();
const OUT = process.argv[2];
const LANG = process.argv[3] ?? "en";
const PORT = 3_323;
const BASE = `http://127.0.0.1:${PORT}`;
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const FROM_BLOCK = String(Math.min(...manifest.transactions.map((t) => Number(t.block))));
const W = {
  en: {
    open: /^Open the chat$/,
    change: "trade less often",
    approve: /^Approve/,
    dismiss: /^Dismiss$|^Not now$/,
    pause: /^Pause$/,
  },
  ko: { open: /^대화 열기$/, change: "덜 자주 거래해", approve: /승인$/, dismiss: /^닫기$|^나중에$/, pause: /^멈춤$/ },
}[LANG];

/** The focused element, and whether a focus indicator is actually drawn on it. */
const focused = () => {
  const e = document.activeElement;
  if (!e || e === document.body) return null;
  const cs = getComputedStyle(e);
  const r = e.getBoundingClientRect();
  const drawn =
    (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow !== "none" && cs.boxShadow !== "");
  return {
    tag: e.tagName.toLowerCase(),
    name: (e.getAttribute("aria-label") || e.textContent || e.getAttribute("placeholder") || "").trim().slice(0, 60),
    drawn,
    visible: r.width > 0 && r.height > 0,
    focusVisible: e.matches(":focus-visible"),
    // WCAG 2.2 2.4.11: the focused control is not hidden under sticky content. Its box is sampled at five points;
    // obscured means none of them shows the control itself
    obscured:
      r.width > 0 &&
      [
        [0.5, 0.5],
        [0.1, 0.1],
        [0.9, 0.1],
        [0.1, 0.9],
        [0.9, 0.9],
      ].every(([fx, fy]) => {
        const x = r.left + r.width * fx;
        const y = r.top + r.height * fy;
        if (y < 0 || y > window.innerHeight || x < 0 || x > window.innerWidth) return true;
        const hit = document.elementFromPoint(x, y);
        return !(hit && (hit === e || e.contains(hit) || hit.contains(e)));
      }),
  };
};

const steps = [];
const failures = [];
const fail = (why) => failures.push(why);

function kill(proc) {
  if (proc && proc.exitCode === null)
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
}

const env = { ...process.env, DARUMA_CHAIN_ID: "133", DARUMA_FROM_BLOCK: FROM_BLOCK };
delete env.DARUMA_RPC_URL;
const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
const app = spawn(process.execPath, [next, "start", "-p", String(PORT)], { cwd: APP_DIR, env, stdio: "ignore" });
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
try {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${BASE}/icon.svg`)).ok) break;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addCookies([{ name: "daruma_lang", value: LANG, url: BASE }]);
  const p = await ctx.newPage();
  const errors = [];
  p.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
  p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  let shot = 0;
  const snap = async (label) => {
    shot += 1;
    await p.screenshot({ path: join(OUT, `${LANG}-${String(shot).padStart(2, "0")}-${label}.png`) });
  };

  /** Tab (or Shift+Tab) until the focused control's name matches, logging every stop on the way. */
  async function tabTo(re, label, { back = false, max = 80 } = {}) {
    for (let i = 0; i < max; i += 1) {
      await p.keyboard.press(back ? "Shift+Tab" : "Tab");
      const f = await p.evaluate(focused);
      steps.push({ label, ...f });
      if (f && (!f.drawn || !f.visible))
        fail(`${label}: focus on "${f.name}" is ${f.visible ? "not drawn" : "hidden"}`);
      if (f && f.visible && f.obscured) fail(`${label}: "${f.name}" takes the focus hidden under other content`);
      if (f && re.test(f.name)) return f;
    }
    fail(`${label}: ${re} never took the focus in ${max} presses`);
    return null;
  }

  // 1. the landing page to the chat
  await p.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(3_000);
  await tabTo(W.open, "landing");
  await snap("open-chat-focused");
  await p.keyboard.press("Enter");
  await p.waitForURL(/\/chat/, { timeout: 30_000 }).catch(() => fail("Enter on the chat link did not open the chat"));
  await p.waitForTimeout(3_000);

  // 2. the composer, a limit change, its proposal card, approve
  await tabTo(/Ask Daruma|다루마에게/, "to the composer");
  await p.keyboard.type(W.change);
  await snap("change-typed");
  await p.keyboard.press("Enter");
  const card = await p.waitForSelector("article.proposal", { timeout: 60_000 }).catch(() => null);
  if (card === null) fail("no proposal card appeared for the limit change");
  await p.waitForTimeout(1_000);
  await snap("proposal");
  const after = await p.evaluate(focused);
  steps.push({ label: "after sending", ...after });
  // the card the visitor asked for takes the focus, so its controls are the next Tab stops
  if (after?.tag !== "article") fail(`after sending, the focus is on "${after?.name}", not the proposal card`);
  const approve = await tabTo(W.approve, "through the proposal", { max: 6 });
  await snap("approve-focused");
  if (approve) {
    await p.keyboard.press("Enter");
    const phase = await p
      .waitForSelector(".phase", { timeout: 30_000 })
      .then((e) => e.textContent())
      .catch(() => null);
    steps.push({ label: "approve pressed", answer: phase });
    if (!phase) fail("pressing approve gave no answer");
    await p.waitForTimeout(500);
    const inView = await p.evaluate(() => {
      const r = document.querySelector(".proposal ~ .phase, .phase")?.getBoundingClientRect();
      return !!r && r.top >= 0 && r.bottom <= window.innerHeight;
    });
    steps.push({ label: "answer on screen", inView });
    if (!inView) fail("the answer to approve is off screen");
    await snap("approve-answer");
  }

  // Dismiss gives the focus back to the composer the request came from
  if (await tabTo(W.dismiss, "to Dismiss", { max: 4 })) {
    await p.keyboard.press("Enter");
    await p.waitForTimeout(300);
    const back = await p.evaluate(focused);
    steps.push({ label: "Dismiss", ...back });
    if (!back || !/Ask Daruma|다루마에게/.test(back.name)) fail(`Dismiss left the focus on "${back?.name}"`);
  }

  // 3. Pause from the strip: the confirm takes the focus, Escape gives it back
  await p.evaluate(() => window.scrollTo(0, 0));
  const pause = await tabTo(W.pause, "to Pause", { back: true, max: 120 });
  if (pause) {
    await p.keyboard.press("Enter");
    await p.waitForTimeout(500);
    const inConfirm = await p.evaluate(() => !!document.activeElement?.closest(".confirm"));
    steps.push({ label: "Pause opened", inConfirm });
    if (!inConfirm) fail("the Pause confirmation did not take the focus");
    await snap("pause-confirm");
    await p.keyboard.press("Escape");
    await p.waitForTimeout(300);
    const back = await p.evaluate(focused);
    steps.push({ label: "Escape", ...back });
    if (!back || !W.pause.test(back.name)) fail(`Escape left the focus on "${back?.name}", not Pause`);
  }

  // 4. `/` in the composer lists the commands; arrow keys move through them, Escape closes the list
  await tabTo(/Ask Daruma|다루마에게/, "back to the composer", { max: 120 });
  await p.keyboard.press("Control+A");
  await p.keyboard.press("Backspace");
  await p.keyboard.type("/");
  const menu = await p.waitForSelector("#chat-commands", { timeout: 5_000 }).catch(() => null);
  if (menu === null) fail("`/` did not open the command list");
  await p.keyboard.press("ArrowDown");
  const selected = await p.evaluate(
    () => document.querySelector("#chat-commands [aria-selected=true]")?.textContent?.trim() ?? null,
  );
  steps.push({ label: "/ then ArrowDown", selected });
  if (!selected) fail("ArrowDown selected no command");
  await snap("commands");
  await p.keyboard.press("Escape");
  if (await p.$("#chat-commands")) fail("Escape did not close the command list");

  steps.push({ label: "console", errors });
  if (errors.length) fail(`console: ${errors[0]}`);
  await ctx.close();
} finally {
  await browser.close();
  kill(app);
}
writeFileSync(join(OUT, `keyboard-${LANG}.json`), JSON.stringify({ steps, failures }, null, 2));
console.log(`${steps.length} steps; ${failures.length} failures`);
for (const f of failures) console.log(`FAIL ${f}`);
