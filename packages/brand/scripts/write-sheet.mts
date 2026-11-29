// Writes preview/sheet.html, the brand sheet, from the code. `test/brand.test.ts` fails when it drifts.
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sheetHtml } from "../src/sheet.js";

const dir = fileURLToPath(new URL("../preview/", import.meta.url));
mkdirSync(dir, { recursive: true });
writeFileSync(dir + "sheet.html", sheetHtml());
