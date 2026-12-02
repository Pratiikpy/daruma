// The state harness (F2, PRD Q3): every screen in every state, caused for real. For each state the app is started
// against the chain proxy (proxy.mjs) with that state's record, the proxy switched to what the state needs, and every
// screen captured on phone and desktop, in the themes and languages chosen; each page's text is kept beside its
// screenshot, with its console errors, failed requests and sideways overflow.
//
//   node test/states/run.mjs <out dir> [state ...]        (run from daruma/app, after `next build`)
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const APP_DIR = process.cwd();
const OUT = process.argv[2];
const ONLY = new Set(process.argv.slice(3));
const PROXY_PORT = 18_790;
const APP_PORT = 3_320;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const manifest = JSON.parse(readFileSync(join(APP_DIR, "..", "deployments", "133.json"), "utf8"));
const FROM_BLOCK = String(Math.min(...manifest.transactions.map((t) => Number(t.block))));

// the record copies: served as recorded, empty, and with one byte changed in its middle
const scratch = mkdtempSync(join(tmpdir(), "daruma-states-"));
const RECORD = { served: join(scratch, "served"), empty: join(scratch, "empty"), broken: join(scratch, "broken") };
cpSync(join(APP_DIR, "test", "fixture", "chat", "record"), RECORD.served, { recursive: true });
mkdirSync(RECORD.empty, { recursive: true });
cpSync(RECORD.served, RECORD.broken, { recursive: true });
{
  const file = join(RECORD.broken, "2026-11-29.jsonl");
  const lines = readFileSync(file, "utf8").split("\n");
  const at = Math.floor(lines.length / 2);
  // one character of the entry's hash changed: its chain no longer links
  lines[at] = lines[at].replace(/"hash":"([0-9a-f])/, (_m, c) => `"hash":"${c === "0" ? "1" : "0"}`);
  writeFileSync(file, lines.join("\n"));
}

// each state: what the chain does before the app starts, what it does once the app has read, and the record served
// "normal" is what testnet runs today: no record served (its first swap waits on B8's funds)
const STATES = [
  { name: "normal", start: "pass", record: null },
  { name: "empty-record", start: "pass", record: "empty" },
  { name: "broken-record", start: "pass", record: "broken" },
  { name: "other-vaults-record", start: "pass", record: "served" },
  { name: "loading", start: "delay", record: null, cold: true },
  { name: "degraded", start: "pass", then: "busy", record: null },
  { name: "down-after-read", start: "pass", then: "down", record: null },
  { name: "down-from-start", start: "down", record: null, cold: true },
].filter((s) => ONLY.size === 0 || ONLY.has(s.name));

// STATES_SCREENS (comma separated, "home" for the landing page) runs part of the screens, so a slow state can be
// taken in pieces short enough for a machine low on memory
const ALL_SCREENS = ["", "chat", "desk", "limits", "proof", "proof/decision/0"];
const SCREENS = process.env.STATES_SCREENS
  ? ALL_SCREENS.filter((x) => process.env.STATES_SCREENS.split(",").includes(x || "home"))
  : ALL_SCREENS;
const ALL_DEVICES = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } };
// STATES_DEVICES ("phone" or "desktop") halves a slow screen's run, for the same reason as STATES_SCREENS
const DEVICES = process.env.STATES_DEVICES
  ? Object.fromEntries(Object.entries(ALL_DEVICES).filter(([d]) => process.env.STATES_DEVICES.split(",").includes(d)))
  : ALL_DEVICES;
// every theme in English, and both languages in one theme: the words of every state in both, the look of every state
// in all four; and a dark device with no theme picked, which must land on Night by itself (PRD F69)
const VARIANTS = [
  ...["charm", "stationery", "pastel", "night"].map((theme) => ({ lang: "en", theme })),
  { lang: "ko", theme: "charm" },
  { lang: "ko", theme: "device-dark" },
];

// axe-core (4.10, installed beside Playwright) run in each shot: WCAG 2.2 A and AA, and the serious or critical
// findings kept with the shot
const AXE = readFileSync(join(process.env.APPDATA, "npm", "node_modules", "axe-core", "axe.min.js"), "utf8");
async function axe(p) {
  await p.addScriptTag({ content: AXE });
  const r = await p.evaluate(() =>
    window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }),
  );
  return r.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 3).map((n) => n.target.join(" ")) }));
}

const setMode = (mode) =>
  fetch(`${PROXY}/__state`, { method: "POST", body: JSON.stringify({ mode }) }).then((r) => r.json());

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
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${url} did not answer in ${ms} ms`);
}

const proxy = spawn(process.execPath, [join(APP_DIR, "test", "states", "proxy.mjs"), String(PROXY_PORT)], {
  stdio: "ignore",
});
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const report = [];
// each shot's record is appended as it is taken, so a run that stops keeps everything it saw
const log = join(OUT, "report.jsonl");
const keep = (row) => {
  report.push(row);
  appendFileSync(log, `${JSON.stringify(row)}\n`);
};
try {
  await new Promise((r) => setTimeout(r, 1500));
  for (const state of STATES) {
    await setMode(state.start);
    const env = {
      ...process.env,
      DARUMA_CHAIN_ID: "133",
      DARUMA_RPC_URL: PROXY,
      DARUMA_FROM_BLOCK: FROM_BLOCK,
      ...(state.record === null ? {} : { DARUMA_RECORD_DIR: RECORD[state.record] }),
    };
    if (state.record === null) delete env.DARUMA_RECORD_DIR;
    // Next's own entry point run by Node: a `.cmd` shim cannot be spawned without a shell on current Node
    const next = join(APP_DIR, "node_modules", "next", "dist", "bin", "next");
    const app = spawn(process.execPath, [next, "start", "-p", String(APP_PORT)], {
      cwd: APP_DIR,
      env,
      stdio: "ignore",
    });
    try {
      await waitFor(`${BASE}/icon.svg`, 120_000);
      if (!state.cold) {
        // the app's first reading, made while the chain answers
        await fetch(`${BASE}/api/card`).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 8_000));
      }
      if (state.then) {
        await setMode(state.then);
        // past the 30 s a reading is served as fresh (lib/fresh, server/cached), so the state shows as it does to a
        // visitor who stays: every screen's reading is then older than the chain allows to be called current
        await new Promise((r) => setTimeout(r, 35_000));
      }
      for (const screen of SCREENS) {
        for (const [device, viewport] of Object.entries(DEVICES)) {
          for (const v of VARIANTS) {
            const deviceDark = v.theme === "device-dark";
            const ctx = await browser.newContext({
              viewport,
              deviceScaleFactor: device === "phone" ? 2 : 1,
              colorScheme: deviceDark ? "dark" : "light",
            });
            await ctx.addCookies([
              { name: "daruma_lang", value: v.lang, url: BASE },
              ...(deviceDark ? [] : [{ name: "daruma_theme", value: v.theme, url: BASE }]),
            ]);
            const p = await ctx.newPage();
            const errors = [];
            const failed = [];
            p.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 240)));
            p.on("pageerror", (e) => errors.push(String(e).slice(0, 240)));
            // every answer of 400 or more, by URL, so a console error names the request behind it
            p.on("response", (r) => {
              if (r.status() >= 400) failed.push(`${r.status()} ${r.url().replace(BASE, "")}`);
            });
            // every request the page makes beyond its own origin: a visit must not depend on, or tell, a third party
            const offsite = [];
            p.on("request", (r) => {
              if (!r.url().startsWith(BASE) && !r.url().startsWith("data:")) offsite.push(r.url().slice(0, 160));
            });
            p.on("requestfailed", (r) => {
              if (!r.url().includes("/api/events")) failed.push(`${r.url()} ${r.failure()?.errorText}`);
            });
            const name = `${state.name}--${screen.replace(/\//g, "_") || "home"}--${device}--${v.lang}-${v.theme}`;
            try {
              await p.goto(`${BASE}/${screen}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
              await p.waitForTimeout(state.name === "loading" ? 1_500 : 4_000);
              // the limits page draws a card only as it nears the screen (F4b); a screenshot and an axe pass read all of them
              await p.addStyleTag({ content: ".limits > .card { content-visibility: visible !important; }" });
              await p.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
              const text = (
                await p
                  .locator("main")
                  .first()
                  .innerText()
                  .catch(() => "")
              )
                .replace(/\s+/g, " ")
                .trim();
              // the strip's wrapper, or the bare strip it renders before the first card
              const strip = (
                await p
                  .locator(".strip-wrap, .strip")
                  .first()
                  .innerText()
                  .catch(() => "")
              ).replace(/\s+/g, " ");
              const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
              const a11y = await axe(p);
              keep({
                name,
                state: state.name,
                screen,
                device,
                ...v,
                strip,
                text,
                errors,
                failed,
                offsite,
                overflow,
                a11y,
              });
            } catch (e) {
              keep({ name, state: state.name, screen, device, ...v, fault: String(e).slice(0, 300) });
            }
            await ctx.close();
          }
        }
      }
    } finally {
      kill(app);
    }
  }
} finally {
  await browser.close();
  kill(proxy);
  rmSync(scratch, { recursive: true, force: true });
}
const bad = report.filter((r) => r.fault || r.overflow || (r.errors ?? []).length || (r.a11y ?? []).length);
console.log(`${report.length} shots; ${bad.length} with a fault, console error, overflow or axe finding`);
for (const r of bad.slice(0, 25))
  console.log(
    r.name,
    JSON.stringify({ fault: r.fault, overflow: r.overflow, errors: (r.errors ?? []).slice(0, 2), a11y: r.a11y }),
  );
