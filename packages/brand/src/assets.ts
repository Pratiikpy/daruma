/** Every standalone SVG the kit ships, by file name. */
import { MASCOT_STATES, markSvg, mascotSvg } from "./mascot.js";
import { THEMES } from "./tokens.js";

export function assetFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const theme of THEMES) {
    out[`mark-${theme}.svg`] = markSvg(theme, 64) + "\n";
    for (const state of MASCOT_STATES) {
      out[`daruma-${state}-${theme}.svg`] = mascotSvg({ state, theme, size: 128 }) + "\n";
    }
    out[`daruma-stopped-${theme}.svg`] = mascotSvg({ state: "settled", bandage: true, theme, size: 128 }) + "\n";
  }
  return out;
}
