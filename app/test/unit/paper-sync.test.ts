// The paper note's sync line (F1 done check 2): how closely the paper market follows mainnet's, and when.
import { describe, expect, it } from "vitest";
import { readTag, runsOn, syncLine } from "../../src/lib/mode";

const at = 1_800_000_000_000;

describe("the paper note's sync line", () => {
  it("names the pools, the widest gap and the age", () => {
    expect(syncLine({ atMs: at, worstBps: 0.4321, pools: 5, error: null }, at / 1000 + 7, "en")).toBe(
      "Prices synced to mainnet 7 s ago: 5 pools, the widest 0.43 bp off.",
    );
    expect(syncLine({ atMs: at, worstBps: 0.001, pools: 5, error: null }, at / 1000, "en")).toContain("under 0.01 bp");
    expect(syncLine({ atMs: at, worstBps: 0.4321, pools: 5, error: null }, at / 1000 + 7, "ko")).toBe(
      "7초 전 메인넷 가격에 맞춤: 풀 5개, 가장 큰 차이 0.43bp.",
    );
  });

  it("says plainly when the last sync failed", () => {
    expect(syncLine({ atMs: at, worstBps: 0, pools: 0, error: "HTTP 429" }, at / 1000 + 30, "en")).toBe(
      "The last price sync failed (HTTP 429), 30 s ago.",
    );
  });
});


describe("paper never reads as live", () => {
  it("tags a chain figure paper on paper mode's copy, live otherwise", () => {
    expect(readTag("paper", "en")).toBe("paper");
    expect(readTag("paper", "ko")).toBe("모의");
    expect(readTag("live", "en")).toBe("live");
    expect(readTag(undefined, "ko")).toBe("실시간");
  });

  it("says where the deployment runs from its chain and mode, never a fixed line", () => {
    expect(runsOn(177, "paper", "en")).toBe(
      "Running in paper mode on a copy of HSK Chain mainnet (chain 177): no real funds.",
    );
    expect(runsOn(133, "live", "en")).toBe("Running on HSK Chain testnet (chain 133) with test funds.");
    expect(runsOn(177, "live", "en")).toBe("Running on HSK Chain mainnet (chain 177) with real funds.");
    expect(runsOn(177, "paper", "ko")).toContain("모의 모드");
  });
});
