// The accessibility sweep (F3, PRD Q4): every screen at the narrow widths, in every theme and both languages, read
// for what a keyboard, screen-reader or reduced-motion user meets. The app runs as built, against HSK Chain testnet.
//
//   node test/a11y/sweep.mjs <out dir>          (run from daruma/app, after `next build`)
//
// A11Y_WIDTHS (default "360,320") and A11Y_SCREENS ("home" for the landing page) take part of it.
// Per shot: sideways overflow, axe at every impact (WCAG 2.2 A and AA plus best practice), the landmarks and headings,
// unnamed controls, the live regions, the animations that run longer than 1 ms with reduced motion on, console errors.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const AXE = readFileSync(join(process.env.APPDATA, "npm", "node_modules", "axe-core", "axe.min.js"), "utf8");
const APP_DIR = process.cwd();
const OUT = process.argv[2];
const PORT = 3_321;
const BASE = `http://127.0.0.1:${PORT}`;
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const FROM_BLOCK = String(Math.min(...manifest.transactions.map((t) => Number(t.block))));

const ALL_SCREENS = ["", "chat", "desk", "limits", "proof", "proof/decision/0"];
const SCREENS = process.env.A11Y_SCREENS
  ? ALL_SCREENS.filter((x) => process.env.A11Y_SCREENS.split(",").includes(x || "home"))
  : ALL_SCREENS;
const WIDTHS = (process.env.A11Y_WIDTHS ?? "360,320").split(",").map(Number);
// every theme in both languages, and a dark device with no theme picked (it lands on Night by itself, PRD F69)
const VARIANTS = ["charm", "stationery", "pastel", "night", "device-dark"].flatMap((theme) =>
  ["en", "ko"].map((lang) => ({ lang, theme })),
);

/** What the page shows a screen reader: landmarks, headings, unnamed controls, live regions. */
function structure() {
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const name = (el) =>
    (el.getAttribute("aria-label") ?? "").trim() ||
    (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim() ||
    (el.textContent ?? "").trim() ||
    (el.getAttribute("title") ?? "").trim() ||
    [...el.querySelectorAll("img[alt]")]
      .map((i) => i.alt)
      .join(" ")
      .trim();
  const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].filter(visible).map((h) => Number(h.tagName[1]));
  const skips = [];
  for (let i = 1; i < headings.length; i += 1) {
    if (headings[i] > headings[i - 1] + 1) skips.push(`h${headings[i - 1]} then h${headings[i]}`);
  }
  const controls = [...document.querySelectorAll("a[href],button,input,select,textarea,summary,[role=button]")]
    .filter(visible)
    .filter((el) => !name(el) && !(el.labels && [...el.labels].some((l) => l.textContent.trim())))
    .map((el) => el.outerHTML.slice(0, 120));
  return {
    mains: document.querySelectorAll("main").length,
    navs: document.querySelectorAll("nav").length,
    h1s: headings.filter((h) => h === 1).length,
    skips,
    unnamed: controls,
    live: document.querySelectorAll("[role=status],[role=alert],[aria-live]").length,
  };
}

async function axe(p) {
  await p.addScriptTag({ content: AXE });
  const r = await p.evaluate(() =>
    window.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    }),
  );
  return r.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    nodes: v.nodes.slice(0, 3).map((n) => n.target.join(" ")),
  }));
}

function kill(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === "win32")
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  else proc.kill("SIGTERM");
}

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${url} did not answer in ${ms} ms`);
}

const env = { ...process.env, DARUMA_CHAIN_ID: "133", DARUMA_FROM_BLOCK: FROM_BLOCK };
delete env.DARUMA_RPC_URL;
delete env.DARUMA_RECORD_DIR;
const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
const app = spawn(process.execPath, [next, "start", "-p", String(PORT)], { cwd: APP_DIR, env, stdio: "ignore" });
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const log = join(OUT, "report.jsonl");
let taken = 0;
let bad = 0;
try {
  await waitFor(`${BASE}/icon.svg`, 120_000);
  await fetch(`${BASE}/api/card`).catch(() => undefined);
  for (const screen of SCREENS) {
    for (const width of WIDTHS) {
      for (const v of VARIANTS) {
        // reduced motion on, so the animations measured are the ones a visitor who asked for none still gets
        const ctx = await browser.newContext({
          viewport: { width, height: 780 },
          deviceScaleFactor: 2,
          reducedMotion: "reduce",
          colorScheme: v.theme === "device-dark" ? "dark" : "light",
        });
        await ctx.addCookies([
          { name: "daruma_lang", value: v.lang, url: BASE },
          ...(v.theme === "device-dark" ? [] : [{ name: "daruma_theme", value: v.theme, url: BASE }]),
        ]);
        const p = await ctx.newPage();
        const errors = [];
        p.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 240)));
        p.on("pageerror", (e) => errors.push(String(e).slice(0, 240)));
        const name = `${screen.replace(/\//g, "_") || "home"}--${width}--${v.lang}-${v.theme}`;
        let row;
        try {
          await p.goto(`${BASE}/${screen}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
          await p.waitForTimeout(4_000);
          // the limits page draws a card only as it nears the screen (F4b); a screenshot and an axe pass read all of them
          await p.addStyleTag({ content: ".limits > .card { content-visibility: visible !important; }" });
          await p.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
          const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          const motion = await p.evaluate(() =>
            document
              .getAnimations()
              .map((a) => ({
                name: a.animationName ?? a.transitionProperty ?? "script",
                ms: Number(a.effect?.getTiming().duration) || 0,
              }))
              .filter((a) => a.ms > 1),
          );
          row = {
            name,
            screen,
            width,
            ...v,
            overflow,
            motion,
            structure: await p.evaluate(structure),
            axe: await axe(p),
            errors,
          };
        } catch (e) {
          row = { name, screen, width, ...v, fault: String(e).slice(0, 300) };
        }
        const s = row.structure;
        const faults = [
          row.fault,
          row.overflow > 1 && `${row.overflow}px sideways`,
          (row.axe ?? []).length && `axe ${row.axe.map((a) => `${a.id}:${a.impact}`).join(",")}`,
          (row.motion ?? []).length && `motion ${JSON.stringify(row.motion)}`,
          (row.errors ?? []).length && `console ${row.errors[0]}`,
          s && s.mains !== 1 && `${s.mains} main`,
          s && s.navs < 1 && "no nav",
          s && s.h1s !== 1 && `${s.h1s} h1`,
          s && s.skips.length && `heading ${s.skips.join("; ")}`,
          s && s.unnamed.length && `unnamed ${s.unnamed[0]}`,
        ].filter(Boolean);
        row.faults = faults;
        appendFileSync(log, `${JSON.stringify(row)}\n`);
        taken += 1;
        if (faults.length) {
          bad += 1;
          console.log(name, faults.join(" | ").slice(0, 400));
        }
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
  kill(app);
}
console.log(`${taken} shots; ${bad} with a finding`);
