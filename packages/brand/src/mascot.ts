/**
 * The daruma, drawn as SVG. Its face is information, never decoration (PRD section 6):
 *
 * - `watching`: both eyes unpainted. It is looking at the pools; no decision is open.
 * - `committed`: one eye painted, as a daruma's first eye is painted when a goal is set. A decision is committed on
 *   chain and not yet settled.
 * - `settled`: both eyes painted. The decision reached its horizon and was graded.
 * - `paused`: eyes closed. The owner paused trading.
 * - `halted`: turned away, showing its back. Trading is halted.
 * - `bandage` (with any face): a stop-loss fired. It stands back up (the `wobble` motion) and carries the bandage.
 *
 * There is no happy, cheering or winning face: it never celebrates a profit (PRODUCT section 10, rule 9).
 * The SVG has no ids, so any number of daruma can share a page.
 */
import { PALETTES, type Palette, type Theme } from "./tokens";

export const MASCOT_STATES = ["watching", "committed", "settled", "paused", "halted"] as const;
export type MascotState = (typeof MASCOT_STATES)[number];
export type Lang = "en" | "ko";

export interface MascotOptions {
  readonly state: MascotState;
  /** A stop-loss fired in this position or this session. */
  readonly bandage?: boolean;
  readonly theme?: Theme;
  /** Rendered size in px; the drawing is 64 x 64. */
  readonly size?: number;
  readonly lang?: Lang;
  /** Decorative copies (beside text that already says the state) are hidden from screen readers. */
  readonly decorative?: boolean;
}

const LABELS: Readonly<Record<MascotState, Readonly<Record<Lang, string>>>> = {
  watching: {
    en: "Daruma with its eyes unpainted: watching, no decision is open",
    ko: "눈을 칠하지 않은 달마: 지켜보는 중이며 열린 결정이 없음",
  },
  committed: {
    en: "Daruma with one eye painted: a decision is committed and waiting to be settled",
    ko: "한쪽 눈을 칠한 달마: 결정을 기록했고 정산을 기다리는 중",
  },
  settled: {
    en: "Daruma with both eyes painted: the decision is settled",
    ko: "두 눈을 칠한 달마: 결정이 정산됨",
  },
  paused: {
    en: "Daruma with its eyes closed: trading is paused",
    ko: "눈을 감은 달마: 거래가 일시 중지됨",
  },
  halted: {
    en: "Daruma turned away: trading is halted",
    ko: "돌아선 달마: 거래가 중단됨",
  },
};

const BANDAGE_LABEL: Readonly<Record<Lang, string>> = {
  en: "; it wears a bandage: a stop-loss fired",
  ko: "; 반창고를 붙임: 손절이 실행됨",
};

/** What the mascot means, for its `aria-label` and for a caption beside it. */
export function mascotLabel(state: MascotState, lang: Lang = "en", bandage = false): string {
  return LABELS[state][lang] + (bandage ? BANDAGE_LABEL[lang] : "");
}

const body = (p: Palette): string =>
  // A daruma: a round-bottomed body, slightly wider at the base, with a gold belt of cord.
  `<path d="M32 4.5C16.5 4.5 7 17 7 33.5 7 50 17.5 60 32 60s25-10 25-26.5C57 17 47.5 4.5 32 4.5Z" fill="${p.mascotBody}" stroke="${p.ink}" stroke-width="2.6" stroke-linejoin="round"/>` +
  `<path d="M17 50.5q15 8.5 30 0" fill="none" stroke="${p.ornament}" stroke-width="3" stroke-linecap="round"/>` +
  `<path d="M22 55.5q10 4 20 0" fill="none" stroke="${p.ornament}" stroke-width="2.4" stroke-linecap="round"/>`;

const face = (p: Palette): string =>
  `<ellipse cx="32" cy="27.5" rx="17.5" ry="14.5" fill="${p.sunk}" stroke="${p.ink}" stroke-width="2.4"/>` +
  // brows like a crane's wings, a moustache like a tortoise's shell: the daruma's long-life marks
  `<path d="M18.5 19.5q5.5-4.5 11 -.5M34.5 19q5.5-4 11 .5" fill="none" stroke="${p.ink}" stroke-width="2.3" stroke-linecap="round"/>` +
  `<path d="M26.5 36.5q2.8-2.4 5.5 0 2.7-2.4 5.5 0" fill="none" stroke="${p.ink}" stroke-width="2" stroke-linecap="round"/>`;

function eyes(p: Palette, state: MascotState): string {
  if (state === "paused") {
    return `<path d="M21 28q4 3.2 8 0M35 28q4 3.2 8 0" fill="none" stroke="${p.ink}" stroke-width="2.4" stroke-linecap="round"/>`;
  }
  const white = (cx: number): string =>
    `<circle cx="${cx}" cy="27.5" r="5.2" fill="#FFFFFF" stroke="${p.ink}" stroke-width="2"/>`;
  const pupil = (cx: number): string => `<circle cx="${cx}" cy="27.5" r="3.8" fill="${p.ink}"/>`;
  // The first eye painted is the daruma's own right, the viewer's left.
  const left = state === "committed" || state === "settled";
  const right = state === "settled";
  return white(25) + white(39) + (left ? pupil(25) : "") + (right ? pupil(39) : "");
}

const back = (p: Palette): string =>
  // Turned away: the plain back of the body, crossed by the charm's cord tied in a bow, its tassel hanging. No face.
  `<path d="M9.5 30q22.5 7 45 0" fill="none" stroke="${p.ornament}" stroke-width="3.4" stroke-linecap="round"/>` +
  `<path d="M32 33.5c-5.5-6-12-6-12-1.5s6.5 4.5 12 1.5c5.5 3 12 3 12-1.5s-6.5-4.5-12 1.5Z" fill="${p.ornament}" stroke="${p.ink}" stroke-width="1.8" stroke-linejoin="round"/>` +
  `<circle cx="32" cy="33.5" r="2.6" fill="${p.ornament}" stroke="${p.ink}" stroke-width="1.6"/>` +
  `<path d="M32 36v6.5" stroke="${p.ink}" stroke-width="1.6" stroke-linecap="round"/>` +
  `<path d="M28.8 42.5h6.4l1.3 7.5h-9Z" fill="${p.ornament}" stroke="${p.ink}" stroke-width="1.6" stroke-linejoin="round"/>` +
  `<path d="M30.4 45v4.6M33.6 45v4.6" stroke="${p.ink}" stroke-width="1.1" stroke-linecap="round" opacity=".6"/>`;

const bandageMark = (p: Palette): string =>
  // A small cross of tape on the upper right of the head.
  `<g transform="rotate(-28 46 12)"><rect x="39" y="9.5" width="14" height="5.2" rx="2.2" fill="${p.surface}" stroke="${p.ink}" stroke-width="1.6"/>` +
  `<rect x="43.5" y="5" width="5.2" height="14" rx="2.2" fill="${p.surface}" stroke="${p.ink}" stroke-width="1.6"/>` +
  `<circle cx="46.1" cy="12.1" r=".9" fill="${p.ink}"/></g>`;

/**
 * The colours a doll is painted in. At night the daruma is still the daytime doll, a sticker with its own dark outline
 * and cream face; drawn in Night's light ink it would read as a ghost of itself.
 */
const paint = (theme: Theme): Palette => PALETTES[theme === "night" ? "charm" : theme];

/** The daruma as an SVG string. */
export function mascotSvg(opts: MascotOptions): string {
  const p = paint(opts.theme ?? "charm");
  const size = opts.size ?? 64;
  const lang = opts.lang ?? "en";
  const label = mascotLabel(opts.state, lang, opts.bandage ?? false);
  const a11y = opts.decorative ? `aria-hidden="true"` : `role="img" aria-label="${label}"`;
  const inner =
    opts.state === "halted"
      ? body(p) + back(p)
      : body(p) + face(p) + eyes(p, opts.state) + (opts.bandage ? bandageMark(p) : "");
  const haltedBandage = opts.state === "halted" && opts.bandage ? bandageMark(p) : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" ${a11y} ` +
    `data-state="${opts.state}"${opts.bandage ? ' data-bandage="true"' : ""}>${inner}${haltedBandage}</svg>`
  );
}

/** The mark: the daruma's face alone, one eye painted, inside a rounded seal. Used as the logo and the favicon. */
export function markSvg(theme: Theme = "charm", size = 32): string {
  const p = paint(theme);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="Daruma">` +
    `<rect x="2" y="2" width="60" height="60" rx="16" fill="${p.mascotBody}" stroke="${p.ink}" stroke-width="2"/>` +
    `<ellipse cx="32" cy="34" rx="20" ry="17" fill="${p.sunk}" stroke="${p.ink}" stroke-width="2.6"/>` +
    `<path d="M17.5 25q6-5 12 -.5M34.5 24.5q6-4.5 12 .5" fill="none" stroke="${p.ink}" stroke-width="2.6" stroke-linecap="round"/>` +
    `<circle cx="24.5" cy="33" r="6" fill="#FFFFFF" stroke="${p.ink}" stroke-width="2.2"/><circle cx="24.5" cy="33" r="3.4" fill="${p.ink}"/>` +
    `<circle cx="39.5" cy="33" r="6" fill="#FFFFFF" stroke="${p.ink}" stroke-width="2.2"/>` +
    `<path d="M27 43.5q2.5-2.2 5 0 2.5-2.2 5 0" fill="none" stroke="${p.ink}" stroke-width="2.2" stroke-linecap="round"/></svg>`
  );
}
