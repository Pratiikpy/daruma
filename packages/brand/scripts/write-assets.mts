// Writes the mascot in every state and theme, and the mark, as standalone SVG files for the README, the favicon and
// the slides. `test/brand.test.ts` fails when a file and the code disagree.
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assetFiles } from "../src/assets.js";

const dir = fileURLToPath(new URL("../assets/", import.meta.url));
mkdirSync(dir, { recursive: true });
for (const [name, svg] of Object.entries(assetFiles())) writeFileSync(dir + name, svg);
