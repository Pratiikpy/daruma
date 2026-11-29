// PRD V14, V11; PRODUCT 4.1: the strip's heartbeat state, its limits line, and its one banner in the product's order.
import { describe, expect, it } from "vitest";
import { banner, heartbeat, heartbeatText, limitsLine, LOW_GAS_WEI, type StripInput } from "../../src/lib/strip";

const NOW = 1_800_000_000;
const base: StripInput = {
  blockTime: NOW,
  lastHeartbeat: NOW - 60,
  quoteDecimals: 6,
  quoteSymbol: "USDT",
  strip: {
    maxTradeQuote: 20_000_000n,
    maxTradesPerDay: 10,
    dailyLossBps: 250,
    stopLossBps: 300,
    expiry: NOW + 30 * 86_400,
    heartbeatTimeout: 7_200,
    symbols: ["WHSK"],
    paused: false,
    entriesPaused: false,
    roles: { agent: "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE", agentGas: 10n ** 17n, entriesPausedReason: "" },
  },
};
const withStrip = (over: Partial<StripInput["strip"]>, top: Partial<StripInput> = {}): StripInput => ({
  ...base,
  ...top,
  strip: { ...base.strip, ...over },
});

describe("the agent's heartbeat", () => {
  it("is alive up to the vault's timeout and stopped one second past it", () => {
    expect(heartbeat(base, NOW).kind).toBe("alive");
    expect(heartbeat(withStrip({}, { lastHeartbeat: NOW - 7_200 }), NOW).kind).toBe("alive");
    expect(heartbeat(withStrip({}, { lastHeartbeat: NOW - 7_201 }), NOW)).toEqual({ kind: "stopped", silent: 7_201 });
    expect(heartbeat(withStrip({}, { lastHeartbeat: 0 }), NOW)).toEqual({ kind: "none" });
  });

  it("follows the vault's dead-man rule: off with a zero timeout, and not for a vault with no agent key", () => {
    const silent = { lastHeartbeat: NOW - 100_000 };
    expect(heartbeat(withStrip({ heartbeatTimeout: 0 }, silent), NOW).kind).toBe("alive");
    const noAgent = withStrip({ roles: { ...base.strip.roles, agent: "0x" + "0".repeat(40) } }, silent);
    expect(heartbeat(noAgent, NOW)).toEqual({ kind: "no agent" });
    expect(banner(noAgent, NOW)).toBeNull();
  });

  it("says its age in both languages", () => {
    expect(heartbeatText({ kind: "alive", silent: 42 }, "en")).toBe("agent alive, last heartbeat 42 s ago");
    expect(heartbeatText({ kind: "stopped", silent: 36_000 }, "en")).toBe("agent stopped: last heartbeat 10 h ago");
    expect(heartbeatText({ kind: "stopped", silent: 36_000 }, "ko")).toBe("에이전트 멈춤: 마지막 신호 10시간 전");
    expect(heartbeatText({ kind: "none" }, "ko")).toMatch(/[가-힣]/);
  });
});

describe("the limits line", () => {
  it("names the pools, the trade size, the count and both stops", () => {
    expect(limitsLine(base, "en")).toBe("WHSK · 20 USDT/trade · 10/day · stop after losing 2.5% · stop loss 3.0%");
    expect(limitsLine(base, "ko")).toBe("WHSK · 20 USDT/거래 · 10/일 · 손실 한도 2.5% · 손절 3.0%");
  });
  it("leaves out a stop loss that is off and says when no pool is enabled", () => {
    expect(limitsLine(withStrip({ stopLossBps: 0, symbols: [] }), "en")).toBe(
      "no pool enabled · 20 USDT/trade · 10/day · stop after losing 2.5%",
    );
  });
});

describe("the one banner", () => {
  const all = withStrip(
    {
      paused: true,
      entriesPaused: true,
      expiry: NOW + 3_600,
      roles: { ...base.strip.roles, agentGas: 0n, entriesPausedReason: "LADDER" },
    },
    { lastHeartbeat: NOW - 10_000 },
  );

  it("follows PRODUCT 4.1's order, each shown only once those above it clear", () => {
    const order: string[] = [];
    let c: StripInput = all;
    for (;;) {
      const b = banner(c, NOW);
      if (b === null) break;
      order.push(b.key);
      c =
        b.key === "halted"
          ? withStrip({ ...c.strip, paused: false }, c)
          : b.key === "safe"
            ? { ...c, lastHeartbeat: NOW - 10 }
            : b.key === "blocked"
              ? withStrip({ ...c.strip, entriesPaused: false }, c)
              : b.key === "expiring"
                ? withStrip({ ...c.strip, expiry: NOW + 30 * 86_400 }, c)
                : withStrip({ ...c.strip, roles: { ...c.strip.roles, agentGas: LOW_GAS_WEI } }, c);
    }
    expect(order).toEqual(["halted", "safe", "blocked", "expiring", "gas"]);
  });

  it("is none when everything is healthy", () => {
    expect(banner(base, NOW)).toBeNull();
  });

  it("gives the reason trading is blocked, and says expired limits block trading", () => {
    expect(
      banner(withStrip({ entriesPaused: true, roles: { ...base.strip.roles, entriesPausedReason: "LADDER" } }), NOW)
        ?.text.en,
    ).toBe("New trades paused (LADDER); exits keep working.");
    expect(banner(withStrip({ expiry: NOW }), NOW)?.key).toBe("expired");
  });

  it("names who paused new trades in both languages", () => {
    const roles = { ...base.strip.roles, entriesPausedReason: "by the guardian" };
    const b = banner(withStrip({ entriesPaused: true, roles }), NOW);
    expect(b?.text.en).toBe("New trades paused (by the guardian); exits keep working.");
    expect(b?.text.ko).toBe("신규 거래 멈춤(가디언이 멈춤). 청산은 계속됩니다.");
  });

  it("names the heartbeat limit in safe mode, in both languages", () => {
    const b = banner(withStrip({}, { lastHeartbeat: NOW - 36_000 }), NOW);
    expect(b?.text.en).toBe(
      "Safe mode: the agent's last heartbeat was 10 h ago, past the vault's 120-minute limit, so anyone may now close an open position while the world price is fresh.",
    );
    expect(b?.text.ko).toMatch(/안전 모드/);
  });

  it("warns of low gas below the threshold only", () => {
    expect(banner(withStrip({ roles: { ...base.strip.roles, agentGas: LOW_GAS_WEI - 1n } }), NOW)?.text.en).toBe(
      "The agent's key holds 0.0049 HSK for gas: too little for a day of heartbeats.",
    );
    expect(banner(withStrip({ roles: { ...base.strip.roles, agentGas: LOW_GAS_WEI } }), NOW)).toBeNull();
  });
});
