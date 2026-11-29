// Writes brand.css from the tokens. `test/brand.test.ts` fails when brand.css and the tokens disagree.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brandCss } from "../src/css.js";

writeFileSync(fileURLToPath(new URL("../brand.css", import.meta.url)), brandCss());
