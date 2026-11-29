/**
 * The judgement of an outside watcher (B9b, PRD V11 and V14): from facts read off the chain alone, is the agent alive,
 * is the keeper doing its duties, and what should the live header say. It never asks the agent or the keeper how they
 * are, so a dead process, a dead gateway or a dead host shows here as silence.
 *
 * What the chain shows:
 * - the agent's last `heartbeat()` (`MandateVault.riskState`), against the mandate's `heartbeatTimeout`: past it,
 *   anyone may close the vault's positions;
 * - the keeper's reference writes (`ReferenceFeed.read`): the keeper writes before a reference would go stale, so a
 *   stale reference means either the keeper is silent or every world price source is down, in which case the keeper
 *   deliberately writes nothing and buying stops (PRD P14). The chain cannot tell those two apart, and the status says
 *   so instead of guessing;
 * - the keeper's settlements (`DecisionBook`): a revealed decision past its horizon plus the settle window, or an
 *   unrevealed one past the longest horizon plus the reveal grace, is overdue, which only the keeper's silence explains.
 */

/** `DecisionBook` constants, read from the contract source (DecisionBook.sol). */
export const SETTLE_WINDOW_S = 600;
export const MAX_HORIZON_S = 7 * 86_400;
export const REVEAL_GRACE_S = 86_400;

export interface PoolFacts {
  readonly pool: string;
  /** Seconds since the keeper last wrote this pool's reference; `null` when it never has. */
  readonly referenceUpdatedAt: number | null;
  readonly maxAge: number;
  readonly enabled: boolean;
}

export interface OpenDecision {
  readonly id: number;
  readonly status: "committed" | "revealed";
  readonly committedAt: number;
  /** Seconds from the commitment to the measurement; known once revealed. */
  readonly horizon: number;
}

export interface Facts {
  readonly chainId: number;
  readonly block: bigint;
  /** The block's own timestamp: every age is measured on chain time, not the watcher's clock. */
  readonly blockTime: number;
  readonly vault: string;
  readonly lastHeartbeat: number;
  readonly heartbeatTimeout: number;
  readonly paused: boolean;
  readonly entriesPaused: boolean;
  readonly ladderStep: number;
  readonly pools: readonly PoolFacts[];
  readonly open: readonly OpenDecision[];
}

export type Level = "ok" | "warn" | "down";

export interface Part {
  readonly level: Level;
  readonly say: string;
}

export interface Status {
  readonly chainId: number;
  readonly block: string;
  readonly blockTime: number;
  readonly vault: string;
  readonly level: Level;
  readonly agent: Part & { readonly lastHeartbeatAge: number | null; readonly timeout: number };
  readonly keeper: Part & { readonly staleReferences: readonly string[]; readonly overdue: readonly number[] };
  readonly trading: Part;
  /** The oldest open decision and how long it has been open (PRD V11: the site shows it). */
  readonly oldestOpen: { readonly id: number; readonly age: number } | null;
  /** The live header's one line (PRD V14). */
  readonly header: string;
}

const worst = (...levels: Level[]): Level =>
  levels.includes("down") ? "down" : levels.includes("warn") ? "warn" : "ok";

function duration(s: number): string {
  if (s < 120) return `${s} s`;
  if (s < 7_200) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3_600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

function judgeAgent(f: Facts): Status["agent"] {
  const timeout = f.heartbeatTimeout;
  if (f.lastHeartbeat === 0) {
    return {
      level: timeout ? "down" : "warn",
      say: "the agent has never sent a heartbeat",
      lastHeartbeatAge: null,
      timeout,
    };
  }
  const age = Math.max(0, f.blockTime - f.lastHeartbeat);
  if (timeout === 0) {
    return {
      level: "ok",
      say: `agent alive, last cycle ${duration(age)} ago (no dead-man limit set)`,
      lastHeartbeatAge: age,
      timeout,
    };
  }
  if (age > timeout) {
    return {
      level: "down",
      say: `agent silent for ${duration(age)}, past its ${duration(timeout)} limit: anyone may now close its positions`,
      lastHeartbeatAge: age,
      timeout,
    };
  }
  if (age > timeout / 2) {
    return {
      level: "warn",
      say: `agent quiet for ${duration(age)} of its ${duration(timeout)} limit`,
      lastHeartbeatAge: age,
      timeout,
    };
  }
  return { level: "ok", say: `agent alive, last cycle ${duration(age)} ago`, lastHeartbeatAge: age, timeout };
}

function overdueAt(d: OpenDecision): number {
  return d.status === "revealed"
    ? d.committedAt + d.horizon + SETTLE_WINDOW_S
    : d.committedAt + MAX_HORIZON_S + REVEAL_GRACE_S + SETTLE_WINDOW_S;
}

function judgeKeeper(f: Facts): Status["keeper"] {
  const stale = f.pools
    .filter((p) => p.enabled && (p.referenceUpdatedAt === null || f.blockTime > p.referenceUpdatedAt + p.maxAge))
    .map((p) => p.pool);
  const overdue = f.open.filter((d) => f.blockTime > overdueAt(d)).map((d) => d.id);
  const parts: string[] = [];
  if (overdue.length)
    parts.push(
      `${overdue.length} decision${overdue.length > 1 ? "s" : ""} overdue for settlement (oldest #${overdue[0]})`,
    );
  if (stale.length) {
    parts.push(
      `world reference stale on ${stale.length} pool${stale.length > 1 ? "s" : ""}: the keeper is silent or every price source is down; buying is stopped, exits stay open`,
    );
  }
  if (overdue.length) return { level: "down", say: `keeper: ${parts.join("; ")}`, staleReferences: stale, overdue };
  if (stale.length) return { level: "warn", say: `keeper: ${parts.join("; ")}`, staleReferences: stale, overdue };
  const ages = f.pools
    .filter((p) => p.enabled && p.referenceUpdatedAt !== null)
    .map((p) => f.blockTime - (p.referenceUpdatedAt as number));
  const newest = ages.length ? Math.min(...ages) : null;
  return {
    level: "ok",
    say:
      newest === null
        ? "keeper: no pool configured yet"
        : `keeper writing, last reference ${duration(Math.max(0, newest))} ago`,
    staleReferences: stale,
    overdue,
  };
}

function judgeTrading(f: Facts): Part {
  if (f.paused) return { level: "warn", say: "trading paused by the owner" };
  if (f.entriesPaused) return { level: "warn", say: "new entries paused; exits open" };
  if (f.ladderStep > 0)
    return { level: "warn", say: `loss ladder at step ${f.ladderStep}: entries smaller or stopped` };
  return { level: "ok", say: "trading inside its limits" };
}

export function judge(f: Facts): Status {
  const agent = judgeAgent(f);
  const keeper = judgeKeeper(f);
  const trading = judgeTrading(f);
  const first = [...f.open].sort((a, b) => a.id - b.id)[0];
  const level = worst(agent.level, keeper.level);
  const lead =
    level === "ok"
      ? agent.say
      : [agent, keeper]
          .filter((p) => p.level !== "ok")
          .map((p) => p.say)
          .join(" · ");
  return {
    chainId: f.chainId,
    block: f.block.toString(),
    blockTime: f.blockTime,
    vault: f.vault,
    level,
    agent,
    keeper,
    trading,
    oldestOpen: first ? { id: first.id, age: Math.max(0, f.blockTime - first.committedAt) } : null,
    header: `HSK Chain ${f.chainId} · block ${f.block.toLocaleString("en-US")} · ${lead}`,
  };
}
