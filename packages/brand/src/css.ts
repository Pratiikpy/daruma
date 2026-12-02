/**
 * The kit's CSS, generated from `tokens.ts`. `brand.css` is this output, checked in so a page can link it without a
 * build step; `test/brand.test.ts` fails if the two drift.
 */
import { LAYOUT, MOTION, PALETTES, RADIUS, SHADOW, SPACE, THEMES, TYPE, type Palette, type Theme } from "./tokens";

const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function palette(p: Palette): string {
  return Object.entries(p)
    .map(([role, value]) => `  --dm-${kebab(role)}: ${value};`)
    .join("\n");
}

function shared(): string {
  const lines: string[] = [
    `  --dm-font-display: ${TYPE.display};`,
    `  --dm-font-ui: ${TYPE.ui};`,
    `  --dm-font-figure: ${TYPE.figure};`,
    ...Object.entries(TYPE.size).map(([k, v]) => `  --dm-text-${k}: ${v}rem;`),
    `  --dm-leading-tight: ${TYPE.leading.tight};`,
    `  --dm-leading-body: ${TYPE.leading.body};`,
    ...Object.entries(SPACE).map(([k, v]) => `  --dm-space-${k}: ${v}px;`),
    ...Object.entries(RADIUS).map(([k, v]) => `  --dm-radius-${k}: ${v}px;`),
    ...Object.entries(SHADOW).map(([k, v]) => `  --dm-shadow-${k}: ${v};`),
    ...Object.entries(MOTION).flatMap(([k, v]) => [`  --dm-motion-${k}: ${v.ms}ms;`, `  --dm-ease-${k}: ${v.easing};`]),
    `  --dm-max-width: ${LAYOUT.maxWidth}px;`,
    `  --dm-rail: ${LAYOUT.rail}px;`,
    `  --dm-gutter: ${LAYOUT.gutter}px;`,
    `  --dm-touch: ${LAYOUT.touchTarget}px;`,
  ];
  return lines.join("\n");
}

const BASE = `
/* Base: the ground, the figures, focus and reduced motion. */
html { background: var(--dm-ground); color: var(--dm-ink); font-family: var(--dm-font-ui);
  line-height: var(--dm-leading-body); -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--dm-ground); }
/* Two-tone ring: a light band inside the focus colour, so it shows on light grounds, the dark paper banner and the accent strip alike. */
:focus-visible { outline: 2px solid var(--dm-surface); outline-offset: 0; box-shadow: 0 0 0 5px var(--dm-focus); border-radius: 4px; }
.dm-figure { font-family: var(--dm-font-figure); font-variant-numeric: tabular-nums; letter-spacing: 0; }
.dm-source { font-family: var(--dm-font-figure); font-size: var(--dm-text-xs); color: var(--dm-muted); }
/* a command a visitor runs: its own block, copied whole, broken between words and only inside a word too long */
.dm-command { display: block; margin-top: var(--dm-space-1); padding: var(--dm-space-2); background: var(--dm-sunk); border-radius: 6px; color: var(--dm-ink); overflow-wrap: break-word; user-select: all; }
.dm-display { font-family: var(--dm-font-display); font-weight: 800; line-height: var(--dm-leading-tight); }
/* Seigaiha, the blue-ocean wave pattern, drawn in the theme's hairline colour: atmosphere for the page ground only, never
   behind figures (cards and wells sit on their own flat surfaces). */
.dm-texture { --dm-wave: color-mix(in srgb, var(--dm-line) 50%, var(--dm-ground)); background-color: var(--dm-ground);
  background-image: radial-gradient(circle at 50% 100%, transparent 13px, var(--dm-wave) 13px, var(--dm-wave) 14.5px, transparent 14.5px),
    radial-gradient(circle at 50% 100%, transparent 7px, var(--dm-wave) 7px, var(--dm-wave) 8.5px, transparent 8.5px);
  background-size: 32px 16px; }

/* The four named motions (tokens.ts MOTION). */
@keyframes dm-wobble { 0% { transform: rotate(0) } 18% { transform: rotate(-11deg) } 38% { transform: rotate(8deg) }
  58% { transform: rotate(-4deg) } 78% { transform: rotate(2deg) } 100% { transform: rotate(0) } }
@keyframes dm-stamp { 0% { transform: scale(1.6) rotate(-14deg); opacity: 0 } 60% { transform: scale(.94) rotate(-8deg); opacity: 1 }
  100% { transform: scale(1) rotate(-8deg); opacity: 1 } }
@keyframes dm-tick { from { opacity: .35 } to { opacity: 1 } }
@keyframes dm-enter { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
.dm-wobble { transform-origin: 50% 92%; animation: dm-wobble var(--dm-motion-wobble) var(--dm-ease-wobble) both; }
.dm-stamp { animation: dm-stamp var(--dm-motion-stamp) var(--dm-ease-stamp) both; }
.dm-tick { animation: dm-tick var(--dm-motion-tick) var(--dm-ease-tick) both; }
.dm-enter { animation: dm-enter var(--dm-motion-enter) var(--dm-ease-enter) both; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 1ms !important; animation-iteration-count: 1 !important;
    transition-duration: 1ms !important; scroll-behavior: auto !important; }
}
`;

/** Night is the one dark theme: the browser draws its own controls and scrollbars to match. */
const scheme = (t: Theme): string => `  color-scheme: ${t === "night" ? "dark" : "light"};`;

/**
 * The whole stylesheet: shared tokens, Charm as the default, Night when the system is dark and no theme was picked,
 * each theme under `[data-theme]`, then the base.
 */
export function brandCss(): string {
  const blocks = [
    "/* Generated from packages/brand/src/tokens.ts by src/css.ts. Do not edit by hand. */",
    `:root {\n${shared()}\n${palette(PALETTES.charm)}\n${scheme("charm")}\n}`,
    `@media (prefers-color-scheme: dark) {\n:root:not([data-theme]) {\n${palette(PALETTES.night)}\n${scheme("night")}\n}\n}`,
    ...THEMES.map((t: Theme) => `[data-theme="${t}"] {\n${palette(PALETTES[t])}\n${scheme(t)}\n}`),
    BASE.trim(),
  ];
  return `${blocks.join("\n\n")}\n`;
}
