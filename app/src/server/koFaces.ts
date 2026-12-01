/**
 * The Korean faces (Noto Sans KR and Noto Serif KR, OFL-1.1, from Fontsource), cut so a page carries only what it sets.
 *
 * Each face comes as 124 slices, each with its `unicode-range`: 95 hold Hangul and Hanja, the rest hold Latin, punctuation,
 * arrows and shapes. 248 `@font-face` rules in every page's CSS cost an English page about 700 ms of main-thread time on a
 * throttled phone (F4b), for text it never sets. So:
 *  - the SHARED rules go to every page: the slices holding a glyph the interface sets (SHARED_GLYPHS), whatever the
 *    language, so every page draws its symbols in the face it always has;
 *  - the HANGUL rules, the rest, go to Korean pages only.
 * An English page that is shown Korean text (a question typed in Korean) draws it in the visitor's system font.
 *
 * The CSS is built from the packages' own stylesheets, and the slices are served from `/fonts/ko/<file>` (see
 * `app/fonts/ko/[file]/route.ts`), so no font file is named twice and none is fetched from a third party.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * What the interface sets outside ASCII and Hangul, and a letter from each Latin slice: the slices holding any of
 * these go to every page. 印 is the landing page's hanko and 한국어 the language switch; the rest are the shapes, arrows
 * and marks of the screens and the brand kit. A test reads the sources and fails if a new one is not listed here.
 */
export const SHARED_GLYPHS = "Aéł印한국어▾…·◇✓✕↗×←“”—≈≤→–≥↓○▲▼▴◎▦◫◈✗−’‘√⁴";

export interface Slice {
  /** The Fontsource slice name, e.g. `noto-sans-kr-[12]-wght-normal`. */
  readonly name: string;
  readonly file: string;
  readonly ranges: readonly (readonly [number, number])[];
  readonly rule: string;
}

interface Family {
  readonly pkg: string;
  readonly css: string;
  /** The family name pages use. */
  readonly family: string;
  readonly weight: string;
  readonly format: string;
}

const FAMILIES: readonly Family[] = [
  {
    pkg: "@fontsource-variable/noto-sans-kr",
    css: "index.css",
    family: "Noto Sans KR",
    weight: "100 900",
    format: "woff2-variations",
  },
  { pkg: "@fontsource/noto-serif-kr", css: "600.css", family: "Noto Serif KR", weight: "600", format: "woff2" },
];

/** `U+f9ca-fa0b,U+ff03` as numeric ranges; a range this cannot read is an error, never a silently dropped rule. */
export function parseRanges(list: string): readonly (readonly [number, number])[] {
  return list.split(",").map((part) => {
    const m = /^\s*U\+([0-9a-fA-F]+)(?:-([0-9a-fA-F]+))?\s*$/.exec(part);
    if (m === null) throw new Error(`unreadable unicode-range entry "${part}"`);
    const from = parseInt(m[1] as string, 16);
    return [from, m[2] === undefined ? from : parseInt(m[2], 16)] as const;
  });
}

const covers = (s: Slice, cp: number): boolean => s.ranges.some(([a, b]) => cp >= a && cp <= b);

/** The slices of one Fontsource stylesheet, as rules naming `family` and fetching from `/fonts/ko/`. */
export function slicesOf(css: string, f: Pick<Family, "family" | "weight" | "format">): readonly Slice[] {
  const out: Slice[] = [];
  for (const m of css.matchAll(/\/\*\s*([^*]+?)\s*\*\/\s*@font-face\s*\{([^}]*)\}/g)) {
    const body = m[2] as string;
    const file = /url\(\.\/files\/([^)]+?\.woff2)\)/.exec(body)?.[1];
    const range = /unicode-range:\s*([^;]+);/.exec(body)?.[1];
    if (file === undefined || range === undefined)
      throw new Error(`a font slice without a woff2 file or range: ${m[1]}`);
    const rule =
      `@font-face{font-family:"${f.family}";font-style:normal;font-display:swap;font-weight:${f.weight};` +
      `src:url(/fonts/ko/${file}) format("${f.format}");unicode-range:${range.trim()}}`;
    out.push({ name: m[1] as string, file, ranges: parseRanges(range), rule });
  }
  return out;
}

/** Which slices every page carries, and which only Korean pages do. */
export function split(slices: readonly Slice[], glyphs: string = SHARED_GLYPHS): { base: Slice[]; hangul: Slice[] } {
  const wanted = [...glyphs].map((c) => c.codePointAt(0) as number);
  const base: Slice[] = [];
  const hangul: Slice[] = [];
  for (const s of slices) (wanted.some((cp) => covers(s, cp)) ? base : hangul).push(s);
  return { base, hangul };
}

export interface KoFaces {
  /** The slices every page carries, and the slices only Korean pages carry, of both families. */
  readonly baseSlices: readonly Slice[];
  readonly hangulSlices: readonly Slice[];
  readonly baseCss: string;
  readonly hangulCss: string;
  /** Slice file name to the file on disk: the only files the route serves. */
  readonly files: ReadonlyMap<string, string>;
}

const NEWLINE = "\n";
let loaded: KoFaces | undefined;

/** Read once per process, from the installed packages. */
export function koFaces(): KoFaces {
  if (loaded !== undefined) return loaded;
  const need = createRequire(join(process.cwd(), "package.json"));
  const base: Slice[] = [];
  const hangul: Slice[] = [];
  const files = new Map<string, string>();
  for (const f of FAMILIES) {
    const dir = dirname(need.resolve(/* turbopackIgnore: true */ `${f.pkg}/package.json`));
    const slices = slicesOf(readFileSync(join(/* turbopackIgnore: true */ dir, f.css), "utf8"), f);
    const parts = split(slices);
    base.push(...parts.base);
    hangul.push(...parts.hangul);
    for (const s of slices) files.set(s.file, join(dir, "files", s.file));
  }
  const hangulCss = hangul.map((s) => s.rule).join(NEWLINE);
  loaded = {
    baseSlices: base,
    hangulSlices: hangul,
    baseCss: base.map((s) => s.rule).join(NEWLINE),
    hangulCss,
    files,
  };
  return loaded;
}
