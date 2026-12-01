// The rule card as rendered (HUMAN 14): the rule in plain exact words and numbers, in both languages, with the notes and
// one way to sign it; and the "Your rules" list's first state. The wallet and the network are not part of this render.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RuleCard, type RuleCardData, type RuleReading } from "../../src/client/RuleCard";
import { buildRule } from "../../src/lib/rules/build";
import { parseRule } from "../../src/lib/rules/parse";
import { ruleToWire } from "../../src/lib/rules/wire";
import { facts, VAULT } from "../support/rulesFacts";

function card(text: string): RuleCardData {
  const r = parseRule(text);
  if (r.kind !== "draft") throw new Error(text);
  const b = buildRule(r.draft, facts(), 5n);
  if (!b.ok) throw new Error(b.reason.en);
  return {
    title: b.described.title,
    words: b.described.words,
    rows: b.now === null ? b.described.rows : [...b.described.rows, b.now],
    notes: b.notes,
    side: b.rule.buy ? "buy" : "sell",
    rule: ruleToWire(b.rule),
    text,
  };
}
const reading = (lang: "en" | "ko"): RuleReading => ({
  lang,
  chainId: 133,
  vault: VAULT,
  epoch: 0n,
  owner: "0x4444444444444444444444444444444444444444",
  quote: { symbol: "USDT", decimals: 6 },
});
const html = (c: RuleCardData, lang: "en" | "ko") =>
  renderToStaticMarkup(<RuleCard reading={reading(lang)} card={c} onDismiss={() => undefined} />);

describe("the rule card", () => {
  it("states the rule in exact words and numbers, with one button to sign it", () => {
    const h = html(card("buy 20 USDT of WHSK under 0.015"), "en");
    expect(h).toContain("<h3>Buy WHSK</h3>");
    expect(h).toContain("Buy up to 20 USDT of WHSK, only while the price is at most 0.014");
    expect(h).toContain('<dt>Total</dt><dd class="dm-figure">up to 20 USDT</dd>');
    expect(h).toContain("<dt>Pool price now</dt>");
    expect(h).toContain("Sign this rule");
    expect(h).toContain("no gas");
    expect(h.match(/<button/g)).toHaveLength(2);
  });

  it("lists the pieces of a plan, and says every default it applied", () => {
    const h = html(card("buy 200 USDT of WHSK over a week"), "en");
    expect(h).toContain("<dt>Each fill</dt>");
    expect(h).toContain("28.571429 USDT");
    expect(h).toContain('<dt>Between fills</dt><dd class="dm-figure">at least 1 day</dd>');
    expect(h).toContain("You gave no price limit, so I set one 3% above the pool&#x27;s price now");
  });

  it("reads in Korean", () => {
    const h = html(card("WHSK를 0.015 이하에서 20 USDT 매수"), "ko");
    expect(h).toContain("<h3>WHSK 매수</h3>");
    expect(h).toContain("이 규칙에 서명");
    expect(h).toContain("<dt>가격 한도</dt>");
    expect(h).toContain("닫기");
  });

  it("describes a sell by its asset and a floor", () => {
    const h = html(card("sell 0.05 WHSK above 70"), "en");
    expect(h).toContain("<h3>Sell WHSK</h3>");
    expect(h).toContain("at least 70.0066 USDT per WHSK");
    expect(h).toContain("up to 0.05 WHSK");
  });
});
