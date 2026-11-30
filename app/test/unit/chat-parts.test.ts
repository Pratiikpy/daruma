// PRODUCT 4.2 and 4.3: the chat's `/` commands each map to something that works (a question the router answers, or the
// strip's own confirmation), and the first-run checklist says each step's state from the chain.
import { describe, expect, it } from "vitest";
import { route } from "../../src/lib/answer/ask";
import { checklist, type ChecklistInput } from "../../src/lib/chat/checklist";
import { COMMANDS, commandOf, matchCommands, questionOf } from "../../src/lib/chat/commands";

describe("the chat's commands", () => {
  it("ask questions the router answers with the kind each command names, in both languages", () => {
    const kinds: Record<string, string> = {
      status: "status",
      positions: "positions",
      pnl: "pnl",
      limits: "limits",
      why: "why",
      help: "help",
    };
    for (const [name, kind] of Object.entries(kinds)) {
      const c = commandOf(`/${name}`);
      expect(c, name).not.toBeNull();
      for (const lang of ["en", "ko"] as const) expect(route(questionOf(c!, lang) ?? ""), `${name} ${lang}`).toBe(kind);
    }
  });

  it("send the three stop commands to the strip's confirmation, never straight to the vault", () => {
    for (const name of ["pause", "resume", "halt"])
      expect(commandOf(`/${name}`)?.run).toEqual({ kind: "strip", act: name });
  });

  it("filter as typed, and are not commands without the slash", () => {
    expect(matchCommands("/").length).toBe(COMMANDS.length);
    expect(matchCommands("/p").map((c) => c.name)).toEqual(["positions", "pnl", "pause"]);
    expect(matchCommands("pnl")).toEqual([]);
    expect(commandOf("/verify")).toBeNull();
  });
});

const NOW = 1_800_000_000;
const OWNER = "0x9b6b4259012307F85c9b692488c02B2c6765ea0f";
const base: ChecklistInput = {
  mode: "live",
  chainId: 133,
  account: OWNER,
  owner: OWNER,
  now: NOW,
  mandateExpiry: NOW + 29 * 86_400,
  equity: 880_000_000_000_000_000n,
  quoteSymbol: "USDT",
  agent: "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE",
  agentExpiry: NOW + 86_400,
  lastHeartbeat: NOW - 60,
  heartbeatTimeout: 7_200,
};

describe("the first-run checklist", () => {
  it("is all done for a funded vault with limits, an authorised agent that is running, and its owner connected", () => {
    const s = checklist(base);
    expect(s.map((x) => [x.key, x.state])).toEqual([
      ["wallet", "done"],
      ["mode", "done"],
      ["limits", "done"],
      ["funds", "done"],
      ["agent", "done"],
      ["running", "done"],
    ]);
    expect(s[1]?.why.en).toBe("Running on HSK Chain testnet (chain 133) with test funds.");
    expect(s[2]?.why.en).toBe("In force for 29 more days.");
    for (const x of s) expect(x.why.ko).toMatch(/[가-힣]/);
  });

  it("says which of paper or live this is, as the node names it", () => {
    const paper = checklist({ ...base, mode: "paper", chainId: 177 }).find((x) => x.key === "mode");
    expect(paper?.why.en).toBe("Running in paper mode on a copy of HSK Chain mainnet (chain 177): no real funds.");
    expect(paper?.why.ko).toContain("모의 모드");
    const live = checklist({ ...base, chainId: 177 }).find((x) => x.key === "mode");
    expect(live?.why.en).toBe("Running on HSK Chain mainnet (chain 177) with real funds.");
  });

  it("says what waits and what needs attention, with why", () => {
    const s = checklist({
      ...base,
      account: "0x0000000000000000000000000000000000000001",
      mandateExpiry: NOW,
      equity: 0n,
      agent: "0x0000000000000000000000000000000000000000",
      lastHeartbeat: NOW - 36_000,
    });
    expect(s.map((x) => [x.key, x.state])).toEqual([
      ["wallet", "attention"],
      ["mode", "done"],
      ["limits", "attention"],
      ["funds", "waiting"],
      ["agent", "waiting"],
      ["running", "attention"],
    ]);
    const step = (over: Partial<ChecklistInput>, key: string) =>
      checklist({ ...base, ...over }).find((x) => x.key === key);
    expect(step({ account: null }, "wallet")?.state).toBe("waiting");
    expect(step({ agentExpiry: NOW }, "agent")?.state).toBe("attention");
    expect(step({ lastHeartbeat: 0 }, "running")?.state).toBe("waiting");
  });
});
