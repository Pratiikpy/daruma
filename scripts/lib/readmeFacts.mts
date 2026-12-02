/**
 * The README holds no number that nothing checks. Every figure a reader sees is wrapped in a fact marker,
 * `<!--f:id-->value<!--/f-->`, and the claims checker recomputes each marked value from its source. Any digit left
 * outside a marker, a code span, a code block, a link target, an HTML tag's attributes or a heading anchor fails the check.
 */

export interface Fact {
  id: string;
  value: string;
}

const MARKER = /<!--f:([a-z0-9-]+)-->([\s\S]*?)<!--\/f-->/g;

/**
 * Names that contain a digit but state no quantity. A name is added here only when it is a product, standard or
 * contract name; a quantity never is.
 */
export const NAMES_WITH_DIGITS = [
  "Uniswap V2",
  "Uniswap V3",
  "SwapRouter02",
  "QuoterV2",
  "EIP-712",
  "EIP-1559",
  "ERC-20",
  "Multicall3",
  "Apache-2.0",
  "v4-core",
  "v3-sdk",
];

/** Every marked fact, in order of appearance. */
export function markedFacts(text: string): Fact[] {
  return [...text.matchAll(MARKER)].map((m) => ({ id: m[1] ?? "", value: (m[2] ?? "").trim() }));
}

/**
 * The text a reader sees as prose, with everything that is not a claim removed: fenced code, inline code, HTML
 * comments other than markers (already removed with their values), link and image targets, HTML tags with their
 * attributes (a width or a badge address states nothing; the words between the tags are still checked), and bare URLs.
 */
export function prose(text: string): string {
  return (
    text
      .replace(MARKER, " ")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`[^`\n]*`/g, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
      .replace(/\]\([^)]*\)/g, "] ")
      .replace(/https?:\/\/\S+/g, " ")
      // an ordered list's markers are Markdown's numbering, not a quantity
      .replace(/^(\s*)\d+\.(?=\s)/gm, "$1")
      .replace(NAMES, " ")
  );
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAMES = new RegExp(NAMES_WITH_DIGITS.map(escape).join("|"), "g");

/** The lines of prose that still hold a digit: each is a number nothing checks. */
export function uncheckedNumbers(text: string): string[] {
  return prose(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\d/.test(l));
}
