/**
 * The brand sheet: every token, the mascot in every state, the verdicts and the motions on one page, generated from
 * the code so it can never show a value the kit does not have. `?theme=stationery` (or `pastel`) switches theme.
 */
import { AA_MARK, AA_TEXT, contrast } from "./contrast.js";
import { MASCOT_STATES, mascotLabel, mascotSvg, markSvg } from "./mascot.js";
import { MOTION, PALETTES, THEMES, TYPE, type Palette, type Theme } from "./tokens.js";
import { FIXED, VERDICTS } from "./voice.js";

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function swatches(p: Palette): string {
  const rows = (Object.keys(p) as (keyof Palette)[]).map((role) => {
    const onGround = contrast(p[role], p.ground);
    return `<li><span class="chip" style="background:${p[role]}"></span><span class="dm-figure">${role}</span>
<span class="dm-source">${p[role]} · ${onGround.toFixed(2)}:1 on ground</span></li>`;
  });
  return `<ul class="swatches">${rows.join("")}</ul>`;
}

function mascots(theme: Theme): string {
  const cells = MASCOT_STATES.map(
    (state) => `<figure>${mascotSvg({ state, theme, size: 96, decorative: true })}
<figcaption><b>${state}</b><span>${esc(mascotLabel(state, "en"))}</span><span lang="ko">${esc(mascotLabel(state, "ko"))}</span></figcaption></figure>`,
  );
  cells.push(`<figure><span class="dm-wobble" style="display:inline-block">${mascotSvg({ state: "settled", bandage: true, theme, size: 96, decorative: true })}</span>
<figcaption><b>after a stop</b><span>${esc(mascotLabel("settled", "en", true))}</span><span lang="ko">${esc(mascotLabel("settled", "ko", true))}</span></figcaption></figure>`);
  return `<div class="mascots">${cells.join("")}</div>`;
}

function verdicts(): string {
  return Object.entries(VERDICTS)
    .map(
      ([k, v]) =>
        `<span class="verdict" data-role="${v.role}" title="${k}"><span aria-hidden="true">${v.glyph}</span> ${v.word.en} <span lang="ko">${v.word.ko}</span></span>`,
    )
    .join("");
}

function checks(p: Palette): string {
  const worst = Math.min(
    ...(["ink", "muted", "accentInk", "gain", "loss", "risk", "refuse", "info"] as const).flatMap((r) =>
      (["ground", "surface", "sunk"] as const).map((g) => contrast(p[r], p[g])),
    ),
  );
  return `<p class="dm-source">Lowest text contrast in this theme: ${worst.toFixed(2)}:1 (AA needs ${AA_TEXT}). Control edge on ground: ${contrast(p.lineStrong, p.ground).toFixed(2)}:1 (needs ${AA_MARK}).</p>`;
}

export function sheetHtml(): string {
  const themes = THEMES.map(
    (t) => `<template data-for="${t}">${swatches(PALETTES[t])}${checks(PALETTES[t])}</template>
<template data-mascots="${t}">${mascots(t)}</template><template data-mark="${t}">${markSvg(t, 56)}</template>`,
  ).join("\n");
  const motions = Object.entries(MOTION)
    .map(
      ([k, m]) =>
        `<li><span class="dm-figure">${k}</span> <span class="dm-source">${m.ms} ms</span> ${esc(m.means)}</li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en" data-theme="charm">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daruma brand sheet</title>
<link rel="stylesheet" href="${TYPE.fontsHref}">
<link rel="stylesheet" href="../brand.css">
<style>
main { max-width: var(--dm-max-width); margin: 0 auto; padding: var(--dm-space-8) var(--dm-space-4) var(--dm-space-16); }
.swatches li > * { min-width: 0; overflow-wrap: anywhere; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--dm-space-4); }
h1 { font-family: var(--dm-font-display); font-size: var(--dm-text-3xl); margin: 0; }
h2 { font-family: var(--dm-font-display); font-size: var(--dm-text-xl); margin: var(--dm-space-10) 0 var(--dm-space-4); }
nav { margin-left: auto; display: flex; flex-wrap: wrap; gap: var(--dm-space-2); }
nav a { min-height: var(--dm-touch); display: inline-flex; align-items: center; padding: 0 var(--dm-space-4); border-radius: var(--dm-radius-pill);
  border: 1.5px solid var(--dm-line-strong); color: var(--dm-ink); text-decoration: none; }
nav a[aria-current="true"] { background: var(--dm-accent); color: var(--dm-on-accent); border-color: var(--dm-accent); }
.swatches { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: var(--dm-space-2) var(--dm-space-4); }
.swatches li { display: grid; grid-template-columns: 36px 1fr; grid-template-rows: auto auto; column-gap: var(--dm-space-3); align-items: center; }
.chip { grid-row: span 2; width: 36px; height: 36px; border-radius: 10px; border: 1.5px solid var(--dm-line-strong); }
.mascots { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: var(--dm-space-4); }
figure { margin: 0; background: var(--dm-surface); border: 1px solid var(--dm-line); border-radius: var(--dm-radius-card); padding: var(--dm-space-4); box-shadow: var(--dm-shadow-card); }
figcaption { display: grid; gap: 2px; font-size: var(--dm-text-sm); }
figcaption span { color: var(--dm-muted); }
.verdicts { display: flex; flex-wrap: wrap; gap: var(--dm-space-2); }
.verdict { display: inline-flex; gap: 6px; align-items: center; padding: 4px 12px; border-radius: var(--dm-radius-pill); font-weight: 700; font-size: var(--dm-text-sm); background: var(--dm-surface); border: 1px solid var(--dm-line); }
.verdict[data-role="gain"], .verdict[data-role="allow"] { color: var(--dm-gain); background: var(--dm-gain-tint); }
.verdict[data-role="loss"] { color: var(--dm-loss); background: var(--dm-loss-tint); }
.verdict[data-role="refuse"] { color: var(--dm-refuse); background: var(--dm-refuse-tint); }
.verdict[data-role="risk"] { color: var(--dm-risk); background: var(--dm-risk-tint); }
.verdict[data-role="muted"] { color: var(--dm-muted); }
.type p { margin: var(--dm-space-2) 0; }
.panel { background: var(--dm-surface); border: 1px solid var(--dm-line); border-radius: var(--dm-radius-doc); padding: var(--dm-space-5); }
</style>
</head>
<body>
<main>
<header><span id="mark"></span><h1>Daruma</h1>
<nav aria-label="Theme">${THEMES.map((t) => `<a href="?theme=${t}" data-theme-link="${t}">${t}</a>`).join("")}</nav></header>
<h2>Mascot states</h2><div id="mascots"></div>
<h2>Verdicts: a glyph, a word and a colour, always together</h2><div class="verdicts">${verdicts()}</div>
<h2>Type</h2>
<div class="type panel">
<p class="dm-display" style="font-size:var(--dm-text-2xl)">The record decides how much it may risk.</p>
<p>${esc(FIXED.agentCannot.en)}</p><p lang="ko">${esc(FIXED.agentCannot.ko)}</p>
<p class="dm-figure" style="font-size:var(--dm-text-xl)">1,012.40 USDT <span class="dm-source">live · block 30,783,146</span></p>
</div>
<h2>Palette</h2><div id="palette"></div>
<h2>Motion</h2><ul class="panel">${motions}</ul>
${themes}
</main>
<script>
const t = new URLSearchParams(location.search).get("theme");
const theme = ${JSON.stringify(THEMES)}.includes(t) ? t : "charm";
document.documentElement.dataset.theme = theme;
const take = (sel) => document.querySelector(sel).content.cloneNode(true);
document.getElementById("palette").append(take('template[data-for="' + theme + '"]'));
document.getElementById("mascots").append(take('template[data-mascots="' + theme + '"]'));
document.getElementById("mark").append(take('template[data-mark="' + theme + '"]'));
document.querySelector('[data-theme-link="' + theme + '"]').setAttribute("aria-current", "true");
</script>
</body>
</html>
`;
}
