import { describe, expect, it } from "vitest";
import { MAX_HORIZON_S, REVEAL_GRACE_S, SETTLE_WINDOW_S, judge, type Facts } from "../../src/judge.js";

const NOW = 1_800_000_000;
const base: Facts = {
  chainId: 133,
  block: 36_364_258n,
  blockTime: NOW,
  vault: "0x58767CDFC12aA4B289f2cb330b35960058Db58fa",
  lastHeartbeat: NOW - 30,
  heartbeatTimeout: 7_200,
  paused: false,
  entriesPaused: false,
  ladderStep: 0,
  pools: [{ pool: "0xff2b", enabled: true, maxAge: 86_400, referenceUpdatedAt: NOW - 600 }],
  open: [],
};
const facts = (over: Partial<Facts>): Facts => ({ ...base, ...over });

describe("the agent, from its on-chain heartbeat", () => {
  it("is alive inside half its limit, and the header says when it last ran", () => {
    const s = judge(base);
    expect(s.level).toBe("ok");
    expect(s.agent.lastHeartbeatAge).toBe(30);
    expect(s.header).toBe("HSK Chain 133 · block 36,364,258 · agent alive, last cycle 30 s ago");
  });
  it("is quiet past half its limit, and down past it, saying anyone may close", () => {
    expect(judge(facts({ lastHeartbeat: NOW - 3_601 })).agent.level).toBe("warn");
    const down = judge(facts({ lastHeartbeat: NOW - 7_201 }));
    expect(down.level).toBe("down");
    expect(down.header).toContain("anyone may now close its positions");
  });
  it("is down when it has never beaten and a limit is set; only a warning when no limit is set", () => {
    expect(judge(facts({ lastHeartbeat: 0 })).agent.level).toBe("down");
    expect(judge(facts({ lastHeartbeat: 0, heartbeatTimeout: 0 })).agent.level).toBe("warn");
    expect(judge(facts({ heartbeatTimeout: 0 })).agent.say).toContain("no dead-man limit set");
  });
  it("measures on chain time, never the watcher's clock", () => {
    // a heartbeat stamped a moment after the block (a node's clock skew) reads as zero, not negative
    expect(judge(facts({ lastHeartbeat: NOW + 5 })).agent.lastHeartbeatAge).toBe(0);
  });
});

describe("the keeper, from what it leaves on chain", () => {
  it("is writing while every enabled reference is fresh", () => {
    const s = judge(base);
    expect(s.keeper.level).toBe("ok");
    expect(s.keeper.say).toBe("keeper writing, last reference 10 min ago");
  });
  it("is a warning, not a verdict, when a reference goes stale: the chain cannot tell a silent keeper from a world price that is down", () => {
    const s = judge(
      facts({ pools: [{ pool: "0xff2b", enabled: true, maxAge: 86_400, referenceUpdatedAt: NOW - 86_401 }] }),
    );
    expect(s.keeper.level).toBe("warn");
    expect(s.keeper.staleReferences).toEqual(["0xff2b"]);
    expect(s.keeper.say).toContain("the keeper is silent or every price source is down");
    expect(s.keeper.say).toContain("exits stay open");
  });
  it("ignores a disabled pool and calls a never-written enabled one stale", () => {
    expect(
      judge(facts({ pools: [{ pool: "0xaa", enabled: false, maxAge: 60, referenceUpdatedAt: null }] })).keeper.level,
    ).toBe("ok");
    expect(
      judge(facts({ pools: [{ pool: "0xaa", enabled: true, maxAge: 60, referenceUpdatedAt: null }] })).keeper
        .staleReferences,
    ).toEqual(["0xaa"]);
  });
  it("is down when a revealed decision is past its horizon and the settle window", () => {
    const committedAt = NOW - 3_600 - SETTLE_WINDOW_S - 1;
    const s = judge(facts({ open: [{ id: 7, status: "revealed", committedAt, horizon: 3_600 }] }));
    expect(s.keeper.level).toBe("down");
    expect(s.keeper.overdue).toEqual([7]);
    expect(s.keeper.say).toContain("1 decision overdue for settlement (oldest #7)");
    const inWindow = judge(
      facts({ open: [{ id: 7, status: "revealed", committedAt: committedAt + 2, horizon: 3_600 }] }),
    );
    expect(inWindow.keeper.level).toBe("ok");
  });
  it("gives an unrevealed decision the longest horizon and the reveal grace before calling it overdue", () => {
    const limit = MAX_HORIZON_S + REVEAL_GRACE_S + SETTLE_WINDOW_S;
    expect(
      judge(facts({ open: [{ id: 3, status: "committed", committedAt: NOW - limit, horizon: 0 }] })).keeper.level,
    ).toBe("ok");
    expect(
      judge(facts({ open: [{ id: 3, status: "committed", committedAt: NOW - limit - 1, horizon: 0 }] })).keeper.level,
    ).toBe("down");
  });
  it("reports the oldest open decision and its age", () => {
    const s = judge(
      facts({
        open: [
          { id: 9, status: "revealed", committedAt: NOW - 100, horizon: 3_600 },
          { id: 4, status: "committed", committedAt: NOW - 900, horizon: 0 },
        ],
      }),
    );
    expect(s.oldestOpen).toEqual({ id: 4, age: 900 });
  });
});

describe("the header and the overall level", () => {
  it("names every part that is not well when something is wrong", () => {
    const s = judge(
      facts({
        lastHeartbeat: NOW - 9_000,
        pools: [{ pool: "0xff2b", enabled: true, maxAge: 60, referenceUpdatedAt: NOW - 61 }],
      }),
    );
    expect(s.level).toBe("down");
    expect(s.header).toContain("agent silent for");
    expect(s.header).toContain("world reference stale");
  });
  it("reports a pause, paused entries and the loss ladder without calling the agent dead", () => {
    expect(judge(facts({ paused: true })).trading.say).toBe("trading paused by the owner");
    expect(judge(facts({ entriesPaused: true })).trading.say).toBe("new entries paused; exits open");
    expect(judge(facts({ ladderStep: 2 })).trading.say).toContain("step 2");
    expect(judge(facts({ paused: true })).level).toBe("ok");
  });
});
