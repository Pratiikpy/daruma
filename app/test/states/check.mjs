// The state harness's assertions (F2 done check 2): each screen in each state says what PRODUCT 9 asks, read from the
// page text run.mjs kept. Run after run.mjs:   node test/states/check.mjs <out dir>
import { readFileSync } from "node:fs";
import { join } from "node:path";

// the latest record of each shot: a state taken again in pieces replaces what an earlier, stopped run saw
const byName = new Map();
for (const line of readFileSync(join(process.argv[2], "report.jsonl"), "utf8").split("\n").filter(Boolean)) {
  const r = JSON.parse(line);
  byName.set(r.name, r);
}
const rows = [...byName.values()];

// [state, screen, language, what the page must say] (a regular expression over the page's text)
const EXPECT = [
  ["normal", "desk", "en", /No decisions to show: the agent's signed record is not available here/],
  // the live card read at a block, whatever the vault holds (vault v2 holds WHSK since its owner's rule filled)
  ["normal", "", "en", /streaming[\s\S]*EQUITY AT THE POOL'S PRICE/i],
  ["empty-record", "desk", "en", /No decisions yet/],
  ["broken-record", "desk", "en", /Could not load decisions: the signed record could not be read or did not verify/],
  ["broken-record", "desk", "ko", /결정을 불러오지 못했습니다/],
  ["other-vaults-record", "desk", "en", /the record served here is another vault's/],
  ["other-vaults-record", "desk", "ko", /다른 금고의 기록/],
  ["loading", "desk", "en", /Still reading the desk from HSK Chain/],
  ["loading", "limits", "en", /Still reading your vault from HSK Chain/],
  ["loading", "proof", "en", /Still reading the decision book from HSK Chain/],
  // the home page shows the reading in progress, or the card once it has landed: both are its loading state, by timing
  ["loading", "", "en", /Reading the vault|block [\d,]+ · \d+ s ago/],
  ["loading", "proof/decision/0", "en", /Still reading this decision from HSK Chain|holds no decision #0/],
  ["loading", "desk", "ko", /아직 읽는 중입니다/],
  // degraded: behind, or, once the stream has heard the RPC's wait, the RPC named with when the next read is
  [
    "degraded",
    "",
    "en",
    /Behind: this block was read \d+ s ago|public RPC asked us to wait\. This block was read \d+ s ago/,
  ],
  ["degraded", "proof", "en", /last reading is shown, as of block/],
  ["degraded", "desk", "en", /asked us to wait/],
  ["down-after-read", "", "en", /Behind: this block was read \d+ s ago/],
  ["down-from-start", "desk", "en", /Could not read the desk from HSK Chain, and there is nothing read before to show/],
  ["down-from-start", "limits", "en", /Could not read your vault, and there is nothing read before to show/],
];
// a cold start with the chain down shows the strip's own words, which sit outside `main`
const STRIP = [["down-from-start", "en", /HSK Chain is not answering yet; trying again/]];

let failed = 0;
const seen = new Set(rows.map((r) => r.state));
for (const [state, screen, lang, re] of EXPECT) {
  if (!seen.has(state)) continue;
  const hit = rows.filter((r) => r.state === state && r.screen === screen && r.lang === lang);
  const bad = hit.filter((r) => !re.test(r.text ?? ""));
  if (hit.length === 0 || bad.length > 0) {
    failed += 1;
    console.log(`FAIL ${state} / ${screen || "home"} / ${lang}: ${re} not in ${bad.length || "any"} of ${hit.length}`);
    if (bad[0]) console.log(`     saw: ${(bad[0].text ?? "").slice(0, 240)}`);
  }
}
for (const [state, lang, re] of STRIP) {
  if (!seen.has(state)) continue;
  const bad = rows.filter((r) => r.state === state && r.lang === lang && !re.test(`${r.strip ?? ""} ${r.text ?? ""}`));
  if (bad.length > 0) {
    failed += 1;
    console.log(`FAIL ${state} strip / ${lang}: ${re} missing on ${bad.length} screens, e.g. ${bad[0].name}`);
  }
}
// every Korean page is in Korean, and no state lets a console error through
for (const r of rows) {
  if (r.lang === "ko" && !/[가-힣]{4,}/.test(r.text ?? "")) {
    failed += 1;
    console.log(`FAIL ${r.name}: the Korean page has no Korean text`);
  }
  if (!("a11y" in r) && !r.fault) {
    failed += 1;
    console.log(`FAIL ${r.name}: taken without axe`);
  }
  if ((r.offsite ?? []).length > 0) {
    failed += 1;
    console.log(`FAIL ${r.name}: requests beyond the app's origin: ${r.offsite.slice(0, 3).join(" ")}`);
  }
  if ((r.a11y ?? []).length > 0) {
    failed += 1;
    console.log(`FAIL ${r.name}: axe ${JSON.stringify(r.a11y).slice(0, 300)}`);
  }
  if ((r.errors ?? []).length > 0 || r.overflow || r.fault) {
    failed += 1;
    console.log(
      `FAIL ${r.name}: ${JSON.stringify({ errors: r.errors, overflow: r.overflow, fault: r.fault }).slice(0, 300)}`,
    );
  }
}
console.log(`${rows.length} shots checked over ${seen.size} states; ${failed} failures`);
process.exit(failed === 0 ? 0 : 1);
