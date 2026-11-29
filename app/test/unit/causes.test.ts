// The spread watch's causes in Korean: every wording the core writes is matched with its numbers kept; an unknown one is
// shown as written.
import { describe, expect, it } from "vitest";
import { causeText, stateText } from "../../src/lib/desk/causes";

describe("the spread watch's causes in both languages", () => {
  it("keeps English as the core wrote it", () => {
    expect(causeText("stale pool: no swap moved it in the last 450 s", "en")).toBe(
      "stale pool: no swap moved it in the last 450 s",
    );
  });

  it("translates every rule's wording with its numbers", () => {
    const cases: [string, string][] = [
      ["world price uncertain (degraded: 2 agreeing venues)", "외부 가격 불확실(저하: 일치하는 거래소 2곳)"],
      [
        "world price uncertain (down: 0 agreeing venues; the books cannot fill 20 USDT)",
        "외부 가격 불확실(중단: 일치하는 거래소 0곳; 호가로 20 USDT를 채울 수 없음)",
      ],
      ["stale pool: no swap moved it in the last 450 s", "정체된 풀: 최근 450초 동안 가격을 움직인 거래 없음"],
      ["thin liquidity: 12.5 bps of impact at this size", "얇은 유동성: 이 크기에서 가격 영향 12.5bp"],
      ["world moved: -63 bps in 240 s, pool has not followed", "외부 가격 이동: 240초 동안 -63bp, 풀은 따라오지 않음"],
      ["unknown", "알 수 없음"],
    ];
    for (const [en, ko] of cases) expect(causeText(en, "ko")).toBe(ko);
  });

  it("shows a wording it does not know as written, and names the world states", () => {
    expect(causeText("something new", "ko")).toBe("something new");
    expect(stateText("degraded", "ko")).toBe("저하");
    expect(stateText("ok", "en")).toBe("ok");
  });
});
