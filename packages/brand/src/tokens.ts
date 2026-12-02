/**
 * Daruma's design tokens: one source for the three themes, the type, the spacing, the shapes and the motion.
 *
 * Charm and festival is the default (PRD section 6, BUILD-MAP "Name and look"); Stationery and Pastel pop are themes
 * the user can pick, and Night is Charm after dark (PRD F69, Q3): the page follows the system's dark setting until the
 * visitor picks a theme. Every colour has a role, and the roles are what the app uses, never a raw value. The contrast of
 * every text role on every ground is proven in `test/brand.test.ts`.
 */

export const THEMES = ["charm", "stationery", "pastel", "night"] as const;
export type Theme = (typeof THEMES)[number];

/** What each colour is for. Text roles must reach 4.5:1 on every ground; `lineStrong` and `focus` 3:1. */
export interface Palette {
  /** The page. */
  readonly ground: string;
  /** Cards and panels. */
  readonly surface: string;
  /** Wells inside a card: table heads, the live card's figures, inputs. */
  readonly sunk: string;
  /** Body text and figures. */
  readonly ink: string;
  /** Captions, source tags, labels. */
  readonly muted: string;
  /** Hairlines and dividers: decoration only, never the only edge of a control. */
  readonly line: string;
  /** The edge of anything a user acts on: inputs, secondary buttons, toggles. */
  readonly lineStrong: string;
  /** The one accent: primary buttons, the mascot's body, the strip. */
  readonly accent: string;
  /** Text and icons on the accent. */
  readonly onAccent: string;
  /** The accent as text on a ground: links, active navigation. */
  readonly accentInk: string;
  /** The mascot's body: the accent, except where a softer tint keeps the character's look (Pastel pop). Never text. */
  readonly mascotBody: string;
  /** Ornament only (cord, tassel, stamps' rims); never text. */
  readonly ornament: string;
  /** A rise in value. Always with ▲ and a word. */
  readonly gain: string;
  /** A fall in value. Always with ▼ and a word. */
  readonly loss: string;
  /** Warnings and limits near their edge: a distinct warm tone, not a second red or green (PRODUCT section 10). */
  readonly risk: string;
  /** A trade the rules allowed. Always with ✓ and a word. */
  readonly allow: string;
  /** A trade the rules refused. Always with ✕ and a word. */
  readonly refuse: string;
  /** Neutral information: links to the chain, the block dot. */
  readonly info: string;
  /**
   * The two series of a chart, in fixed order: the first is the vault's own line (equity, the pool's price), the second
   * the reference beside it (the world price). Checked with the dataviz validator against this theme's surface: inside
   * the lightness band, above the chroma floor, apart for every kind of colour blindness (2026-11-29).
   */
  readonly series1: string;
  readonly series2: string;
  /** The keyboard focus ring. */
  readonly focus: string;
  /** Tints behind badges and chips; text on them uses the matching role. */
  readonly gainTint: string;
  readonly lossTint: string;
  readonly riskTint: string;
  readonly refuseTint: string;
  /** Paper mode's badge and banner (rule 8: paper and live never look alike). */
  readonly paper: string;
  readonly onPaper: string;
  /** Live mode's badge. */
  readonly live: string;
  readonly onLive: string;
}

export const PALETTES: Readonly<Record<Theme, Palette>> = {
  charm: {
    ground: "#FFF6E6",
    surface: "#FFFDF8",
    sunk: "#FFF1D6",
    ink: "#1F2A44",
    muted: "#4C5670",
    line: "#E8D9B8",
    lineStrong: "#8F7B52",
    accent: "#B5261E",
    onAccent: "#FFF6E6",
    accentInk: "#8E1F17",
    mascotBody: "#C8372D",
    ornament: "#E0B04A",
    gain: "#1A5C4A",
    loss: "#A3241B",
    risk: "#7A5A12",
    allow: "#1A5C4A",
    refuse: "#7B1E3A",
    info: "#2D4F7C",
    series1: "#B5261E",
    series2: "#3468B4",
    focus: "#2D4F7C",
    gainTint: "#E3F0E9",
    lossTint: "#FBE3DF",
    riskTint: "#FBEFC9",
    refuseTint: "#F6E1E8",
    paper: "#1F2A44",
    onPaper: "#FFF6E6",
    live: "#1A5C4A",
    onLive: "#FFFFFF",
  },
  stationery: {
    ground: "#F7F3EA",
    surface: "#FFFFFF",
    sunk: "#EFE8D8",
    ink: "#2B2A28",
    muted: "#5E5A52",
    line: "#DDD3BF",
    lineStrong: "#8A8170",
    accent: "#B8361C",
    onAccent: "#FFFFFF",
    accentInk: "#A3301A",
    mascotBody: "#D9482B",
    ornament: "#D9A441",
    gain: "#2F6B3F",
    loss: "#B3261E",
    risk: "#7F5300",
    allow: "#2F6B3F",
    refuse: "#7A2E4F",
    info: "#2C5A8A",
    series1: "#B8361C",
    series2: "#3468B4",
    focus: "#2C5A8A",
    gainTint: "#E4EFE4",
    lossTint: "#F8E1DE",
    riskTint: "#F6EBCF",
    refuseTint: "#F2E2E9",
    paper: "#2B2A28",
    onPaper: "#F7F3EA",
    live: "#2F6B3F",
    onLive: "#FFFFFF",
  },
  pastel: {
    ground: "#FFF7EC",
    surface: "#FFFFFF",
    sunk: "#FDEFF3",
    ink: "#2D2A4A",
    muted: "#5C5878",
    line: "#F1D9E2",
    lineStrong: "#9A7F8C",
    accent: "#C93D68",
    onAccent: "#FFFFFF",
    accentInk: "#B02A52",
    mascotBody: "#FF7A93",
    ornament: "#FFC857",
    gain: "#1F6B57",
    loss: "#B42346",
    risk: "#7E4F00",
    allow: "#1F6B57",
    refuse: "#6D3FA0",
    info: "#2F5F9E",
    series1: "#C93D68",
    series2: "#3468B4",
    focus: "#2F5F9E",
    gainTint: "#E2F3EC",
    lossTint: "#FDE3EA",
    riskTint: "#FFF0CC",
    refuseTint: "#EEE5F8",
    paper: "#2D2A4A",
    onPaper: "#FFF7EC",
    live: "#1F6B57",
    onLive: "#FFFFFF",
  },
  night: {
    // Charm after dark: lantern vermilion and gold cord on a deep indigo night, cream ink. Every pair checked like
    // the light themes; the two series checked with the dataviz validator in its dark band against this surface
    // (2026-12-02).
    ground: "#141A2E",
    surface: "#1C2340",
    sunk: "#0F1426",
    ink: "#F4ECDC",
    muted: "#BDB6A8",
    line: "#2E3658",
    lineStrong: "#8790B0",
    accent: "#CC3A2A",
    onAccent: "#FFFFFF",
    accentInk: "#FF9A8A",
    mascotBody: "#C8372D",
    ornament: "#E0B04A",
    gain: "#62CFA6",
    loss: "#FF928A",
    risk: "#EBC46C",
    allow: "#62CFA6",
    refuse: "#F2A0C8",
    info: "#94B8F2",
    series1: "#E8604F",
    series2: "#5B8CDB",
    focus: "#94B8F2",
    gainTint: "#173B35",
    lossTint: "#41212A",
    riskTint: "#3B3222",
    refuseTint: "#3D2440",
    paper: "#F4ECDC",
    onPaper: "#141A2E",
    live: "#62CFA6",
    onLive: "#0C1A16",
  },
};

/** Text roles and the grounds they appear on: every pair must reach 4.5:1. */
export const TEXT_ROLES = ["ink", "muted", "accentInk", "gain", "loss", "risk", "allow", "refuse", "info"] as const;
export const GROUNDS = ["ground", "surface", "sunk"] as const;
/** Coloured text on its own tint (badges and chips). */
export const TINT_PAIRS = [
  ["gain", "gainTint"],
  ["loss", "lossTint"],
  ["risk", "riskTint"],
  ["refuse", "refuseTint"],
  ["allow", "gainTint"],
] as const;
/** Text on a filled colour. */
export const FILL_PAIRS = [
  ["onAccent", "accent"],
  ["onPaper", "paper"],
  ["onLive", "live"],
] as const;
/** Non-text marks that identify a control or state (WCAG 1.4.11): 3:1 on the grounds. */
export const MARK_ROLES = ["lineStrong", "focus", "accent"] as const;

/** Type. Display in a Mincho for the Japanese feel; UI in a rounded gothic with a matching Korean face; every figure
 * in a monospace (PRODUCT section 10: numbers stay serious). */
export const TYPE = {
  display: "'Shippori Mincho', 'Noto Serif KR', serif",
  ui: "'Zen Kaku Gothic New', 'Noto Sans KR', system-ui, sans-serif",
  figure: "'DM Mono', 'Noto Sans KR', ui-monospace, monospace",
  fontsHref:
    "https://fonts.googleapis.com/css2?family=Shippori+Mincho:wght@600;800&family=Zen+Kaku+Gothic+New:wght@400;500;700&family=DM+Mono:wght@400;500&family=Noto+Sans+KR:wght@400;500;700&family=Noto+Serif+KR:wght@600&display=swap",
  /** A 1.2 scale from 16 px; sizes in rem. */
  size: { xs: 0.75, sm: 0.875, md: 1, lg: 1.2, xl: 1.44, "2xl": 1.728, "3xl": 2.488 },
  leading: { tight: 1.2, body: 1.55 },
} as const;

/** Spacing on a 4 px base, in px. */
export const SPACE = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48, 16: 64 } as const;

/** Soft shapes: radii in px. Documents (proof, ruling, approval) use `doc`, so they read as paper, not toys. */
export const RADIUS = { doc: 6, card: 18, control: 12, pill: 999 } as const;

/** Elevation: warm, low shadows. */
export const SHADOW = {
  card: "0 1px 0 rgba(31,42,68,.06), 0 6px 18px -10px rgba(31,42,68,.22)",
  lifted: "0 2px 0 rgba(31,42,68,.06), 0 14px 30px -14px rgba(31,42,68,.32)",
} as const;

/**
 * Motion with meaning (PRODUCT section 10). Each named motion says one thing; all of them stop under
 * `prefers-reduced-motion: reduce`, where state changes still show, instantly.
 */
export const MOTION = {
  /** The daruma rocks and rights itself: a block arrived, or it took a stop-loss and stood back up. */
  wobble: { ms: 900, easing: "cubic-bezier(.34,1.56,.64,1)", means: "a new block, or standing up again after a stop" },
  /** A hanko stamp pressed down: a proposal was approved or a record verified. */
  stamp: { ms: 420, easing: "cubic-bezier(.2,.8,.2,1)", means: "approved, or verified" },
  /** Figures that change fade from the old value: the number moved, nothing else. */
  tick: { ms: 260, easing: "ease-out", means: "a figure changed" },
  /** Panels and cards entering. */
  enter: { ms: 220, easing: "cubic-bezier(.2,.8,.2,1)", means: "new content" },
} as const;

/** Layout. The desk is a 12-column grid at 1200 px; phones hold one column down to 360 px (PRODUCT 4.10). */
export const LAYOUT = {
  maxWidth: 1240,
  rail: 88,
  gutter: 24,
  phoneMin: 360,
  phoneBreak: 760,
  touchTarget: 44,
} as const;
