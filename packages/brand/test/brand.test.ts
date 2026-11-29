import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LAYOUT,
  MOTION,
  AA_MARK,
  AA_TEXT,
  FILL_PAIRS,
  FIXED,
  GROUNDS,
  MARK_ROLES,
  MASCOT_STATES,
  PALETTES,
  TEXT_ROLES,
  THEMES,
  TINT_PAIRS,
  TX_STATES,
  VERDICTS,
  assetFiles,
  brandCss,
  contrast,
  mascotLabel,
  mascotSvg,
  markSvg,
  say,
  sheetHtml,
} from "../src/index.js";

const root = (p: string): string => fileURLToPath(new URL(`../${p}`, import.meta.url));

describe("contrast (WCAG 2.2 AA) in every theme", () => {
  it("matches the known reference values", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
  });
  for (const theme of THEMES) {
    const p = PALETTES[theme];
    it(`${theme}: every text role reaches 4.5:1 on every ground`, () => {
      const fails = TEXT_ROLES.flatMap((fg) =>
        GROUNDS.map((bg) => [fg, bg, contrast(p[fg], p[bg])] as const).filter(([, , r]) => r < AA_TEXT),
      );
      expect(fails).toEqual([]);
    });
    it(`${theme}: coloured text on its tint and text on fills reach 4.5:1`, () => {
      const pairs = [...TINT_PAIRS, ...FILL_PAIRS] as const;
      const fails = pairs.map(([fg, bg]) => [fg, bg, contrast(p[fg], p[bg])] as const).filter(([, , r]) => r < AA_TEXT);
      expect(fails).toEqual([]);
    });
    it(`${theme}: control edges, focus and the accent reach 3:1 on ground and surface`, () => {
      const fails = MARK_ROLES.flatMap((m) =>
        (["ground", "surface"] as const)
          .map((bg) => [m, bg, contrast(p[m], p[bg])] as const)
          .filter(([, , r]) => r < AA_MARK),
      );
      expect(fails).toEqual([]);
    });
  }
});

describe("the focus ring shows on every surface it can sit on", () => {
  for (const theme of THEMES) {
    it(`${theme}: one of its two bands reaches 3:1 against grounds, the accent strip and the paper banner`, () => {
      const p = PALETTES[theme];
      const fails = (["ground", "surface", "sunk", "accent", "paper", "live"] as const).filter(
        (bg) => Math.max(contrast(p.focus, p[bg]), contrast(p.surface, p[bg])) < AA_MARK,
      );
      expect(fails).toEqual([]);
    });
  }
});

describe("brand.css", () => {
  it("is exactly what the tokens generate", () => {
    expect(readFileSync(root("brand.css"), "utf8").replace(/\r\n/g, "\n")).toBe(brandCss());
  });
  it("defines every role for every theme and stops motion on request", () => {
    const css = brandCss();
    for (const theme of THEMES) expect(css).toContain(`[data-theme="${theme}"]`);
    for (const role of [...TEXT_ROLES, "lineStrong", "ornament", "paper", "live"]) {
      expect(css).toContain(`--dm-${role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:`);
    }
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[^}]*animation-duration: 1ms/);
  });
});

describe("the mascot", () => {
  it("draws every state differently, in every theme", () => {
    for (const theme of THEMES) {
      const drawn = MASCOT_STATES.map((state) => mascotSvg({ state, theme }));
      expect(new Set(drawn).size).toBe(MASCOT_STATES.length);
      for (const svg of drawn) {
        expect(svg.startsWith("<svg")).toBe(true);
        expect(svg).not.toMatch(/\sid=/); // no ids: many may share a page
      }
    }
  });
  it("paints the eyes as the PRD says: none, one, two; closed when paused; no face when halted", () => {
    const pupils = (s: string): number => (s.match(/r="3.8"/g) ?? []).length;
    expect(pupils(mascotSvg({ state: "watching" }))).toBe(0);
    expect(pupils(mascotSvg({ state: "committed" }))).toBe(1);
    expect(pupils(mascotSvg({ state: "settled" }))).toBe(2);
    expect(mascotSvg({ state: "paused" })).not.toContain('fill="#FFFFFF"');
    expect(mascotSvg({ state: "halted" })).not.toContain("<ellipse");
  });
  it("adds a bandage to any state, and says so", () => {
    for (const state of MASCOT_STATES) {
      const svg = mascotSvg({ state, bandage: true });
      expect(svg).toContain('data-bandage="true"');
      expect(svg).toContain("stop-loss fired");
    }
  });
  it("labels every state in English and Korean, and can be decorative", () => {
    for (const state of MASCOT_STATES) {
      expect(mascotLabel(state, "en").length).toBeGreaterThan(10);
      expect(mascotLabel(state, "ko")).toMatch(/[가-힣]/);
      expect(mascotSvg({ state, lang: "ko" })).toContain(`aria-label="${mascotLabel(state, "ko")}"`);
    }
    const quiet = mascotSvg({ state: "watching", decorative: true });
    expect(quiet).toContain('aria-hidden="true"');
    expect(quiet).not.toContain("aria-label");
  });
  it("has no state that celebrates", () => {
    const all = MASCOT_STATES.map((s) => mascotLabel(s, "en")).join(" ");
    expect(all).not.toMatch(/win|profit|happy|celebrat|cheer/i);
  });
  it("ships its SVG files exactly as the code draws them", () => {
    const files = assetFiles();
    expect(Object.keys(files)).toHaveLength(THEMES.length * (MASCOT_STATES.length + 2));
    expect(readdirSync(root("assets")).sort()).toEqual(Object.keys(files).sort());
    for (const [name, svg] of Object.entries(files)) {
      expect(readFileSync(root(`assets/${name}`), "utf8").replace(/\r\n/g, "\n")).toBe(svg);
    }
    expect(markSvg("pastel")).toContain(PALETTES.pastel.mascotBody);
  });
});

describe("the fixed words", () => {
  const numbers = (s: string): string[] => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).sort();
  const slots = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort();
  it("keep every number and placeholder of the English line in the Korean line", () => {
    for (const table of [FIXED, TX_STATES]) {
      for (const [key, line] of Object.entries(table)) {
        expect([key, numbers(line.ko)]).toEqual([key, numbers(line.en)]);
        expect([key, [...new Set(slots(line.ko))]]).toEqual([key, [...new Set(slots(line.en))]]);
        expect(line.ko).toMatch(/[가-힣]/);
      }
    }
  });
  it("pair every verdict with a glyph and a word in both languages", () => {
    for (const v of Object.values(VERDICTS)) {
      expect(v.glyph.length).toBeGreaterThan(0);
      expect(v.word.en.length).toBeGreaterThan(0);
      expect(v.word.ko).toMatch(/[가-힣]/);
    }
  });
  it("fill placeholders and refuse a missing value", () => {
    expect(say(FIXED.aboveTradeLimit, "en", { limit: 50 })).toBe(
      "This would be above your limit of 50 USDT a trade. I can do 50, or you can change the limit.",
    );
    expect(() => say(FIXED.aboveTradeLimit, "ko")).toThrow("missing value for {limit}");
  });
  it("say nothing was sent wherever a trade did not happen", () => {
    for (const key of ["chainUnreachable", "refusedByTradesPerDay"] as const)
      expect(FIXED[key].en).toContain("Nothing was sent.");
  });
});

describe("the brand sheet", () => {
  it("is exactly what the code generates", () => {
    expect(readFileSync(root("preview/sheet.html"), "utf8").replace(/\r\n/g, "\n")).toBe(sheetHtml());
  });
});

describe("docs/DESIGN.md matches the kit", () => {
  const guide = readFileSync(root("../../docs/DESIGN.md"), "utf8");
  it("states each motion with its real duration", () => {
    for (const [name, m] of Object.entries(MOTION)) expect(guide).toContain(`| \`${name}\` | ${m.ms} ms |`);
  });
  it("states each theme's accent and ground, and every mascot state", () => {
    for (const theme of THEMES) {
      expect(guide).toContain("`" + PALETTES[theme].accent + "`");
      expect(guide).toContain("`" + PALETTES[theme].ground + "`");
    }
    for (const state of MASCOT_STATES) expect(guide).toContain("`" + state + "`");
  });
  it("states the layout numbers", () => {
    expect(guide).toContain(`${LAYOUT.rail} px`);
    expect(guide).toContain(`${LAYOUT.phoneBreak} px`);
    expect(guide).toContain(`${LAYOUT.phoneMin} px`);
    expect(guide).toContain(`${LAYOUT.touchTarget} px`);
    expect(guide).toContain(`${LAYOUT.gutter} px`);
  });
});
