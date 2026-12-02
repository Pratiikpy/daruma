/**
 * The owner's rules as the Limits screen lists them: what the gateway keeps (the rule, the owner's words) joined with
 * what the vault counts (filled, last fill, cancelled), each one in the words it was signed in, with its state and what
 * the owner can do with it. A rule signed before "Stop every rule" is still in the gateway's list but the vault no
 * longer accepts it, so each one's digest is worked out at each epoch to tell which epoch it was signed under.
 */
import type { Bilingual } from "../i18n";
import { describeRule, utcText, type Row } from "./describe";
import { readable } from "../figures";
import { plainUnits } from "./price";
import { ruleDigest } from "./typed";
import type { RuleFacts, RuleTerms } from "./types";
import { ruleFromWire } from "./wire";

export type RuleState = "active" | "waiting" | "filled" | "expired" | "cancelled" | "revoked";

export interface RuleItem {
  readonly ruleId: `0x${string}`;
  readonly side: "buy" | "sell";
  readonly title: Bilingual;
  readonly words: Bilingual;
  readonly rows: readonly Row[];
  /** The owner's own words, as they were kept with the rule. */
  readonly text: string;
  readonly state: RuleState;
  /** When a waiting rule may fill again (unix seconds). */
  readonly waitingUntil: number | null;
  readonly progress: Bilingual;
  /** How much of the total has been filled, 0 to 100. */
  readonly progressPct: number;
  /** The owner or the guardian may still cancel it. */
  readonly canCancel: boolean;
  /** It has filled at least once, so what it cost can be read (X6). */
  readonly hasFills: boolean;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
/** Epochs searched when working out which one a rule was signed under: far more than "Stop every rule" is ever pressed. */
const MAX_EPOCHS_SEARCHED = 256;

/** The epoch `rule` was signed under, or null when none of the epochs up to the vault's now gives `id`. */
export function signedEpoch(
  rule: RuleTerms,
  id: string,
  f: Pick<RuleFacts, "chainId" | "vault" | "epoch">,
): bigint | null {
  const want = id.toLowerCase();
  const first = f.epoch > BigInt(MAX_EPOCHS_SEARCHED) ? f.epoch - BigInt(MAX_EPOCHS_SEARCHED) : 0n;
  for (let e = f.epoch; e >= first; e--) {
    if (ruleDigest(rule, { chainId: f.chainId, vault: f.vault, epoch: e }).toLowerCase() === want) return e;
    if (e === 0n) break;
  }
  return null;
}

interface Listed {
  readonly ruleId: `0x${string}`;
  readonly rule: RuleTerms;
  readonly text: string;
  readonly at: number;
  readonly filled: bigint;
  readonly lastFill: bigint;
  readonly cancelled: boolean;
}

function readListed(raw: unknown): Listed {
  if (raw === null || typeof raw !== "object") throw new Error("a rule in the list is not an object");
  const o = raw as Record<string, unknown>;
  if (typeof o.ruleId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.ruleId))
    throw new Error("a rule in the list has no id");
  const num = (v: unknown, name: string): bigint => {
    if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw new Error(`${name} is not a whole number`);
    return BigInt(v);
  };
  return {
    ruleId: o.ruleId.toLowerCase() as `0x${string}`,
    rule: ruleFromWire(o.rule),
    text: typeof o.text === "string" ? o.text : "",
    at: typeof o.at === "number" ? o.at : 0,
    filled: num(o.filled, "filled"),
    lastFill: num(o.lastFill, "lastFill"),
    cancelled: o.cancelled === true,
  };
}

/** The signed rule the gateway lists under `id`, or null: what a cost is read for, never terms the caller sends. */
export function listedRule(
  listing: unknown,
  id: string,
): { readonly ruleId: `0x${string}`; readonly rule: RuleTerms } | null {
  const rules = (listing as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules)) throw new Error("the gateway's list of rules is missing");
  const want = id.toLowerCase();
  const l = rules.map(readListed).find((x) => x.ruleId === want);
  return l === undefined ? null : { ruleId: l.ruleId, rule: l.rule };
}

/** Each rule the gateway lists, as the owner reads it, newest first. A list that does not read is an error. */
export function ruleItems(listing: unknown, f: RuleFacts): RuleItem[] {
  const rules = (listing as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules)) throw new Error("the gateway's list of rules is missing");
  const q = { symbol: f.quoteSymbol, decimals: f.quoteDecimals };
  return rules
    .map(readListed)
    .sort((a, b) => b.at - a.at)
    .map((l): RuleItem => {
      const r = l.rule;
      const pool = f.pools.find((p) => p.pool.toLowerCase() === r.pool.toLowerCase());
      const epoch = signedEpoch(r, l.ruleId, f);
      const waitingUntil = l.lastFill === 0n ? null : Number(l.lastFill) + r.minInterval;
      const state: RuleState = l.cancelled
        ? "cancelled"
        : epoch !== f.epoch
          ? "revoked"
          : l.filled >= r.total
            ? "filled"
            : r.expiry < BigInt(f.now)
              ? "expired"
              : waitingUntil !== null && waitingUntil > f.now
                ? "waiting"
                : "active";
      const decimals = r.buy ? f.quoteDecimals : (pool?.assetDecimals ?? 0);
      const unit = r.buy ? f.quoteSymbol : (pool?.symbol ?? "");
      const progress = bi(
        `${readable(l.filled, decimals)} of ${plainUnits(r.total, decimals)} ${unit} filled`.trim(),
        `${plainUnits(r.total, decimals)} ${unit} 중 ${readable(l.filled, decimals)} 체결`.replace("  ", " "),
      );
      const pct = r.total === 0n ? 0 : Number((l.filled * 100n) / r.total);
      const canCancel = state === "active" || state === "waiting";
      if (pool === undefined) {
        const where = `${r.pool.slice(0, 6)}…${r.pool.slice(-4)}`;
        return {
          ruleId: l.ruleId,
          side: r.buy ? "buy" : "sell",
          title: bi(`${r.buy ? "Buy" : "Sell"} in pool ${where}`, `풀 ${where} ${r.buy ? "매수" : "매도"}`),
          words: bi(
            `A rule for pool ${r.pool}, which this vault does not list; it ends ${utcText(r.expiry)}.`,
            `이 금고에 등록되지 않은 풀 ${r.pool}의 규칙입니다. 종료: ${utcText(r.expiry)}.`,
          ),
          rows: [{ key: "ends", label: bi("Ends", "종료"), value: bi(utcText(r.expiry), utcText(r.expiry)) }],
          text: l.text,
          state,
          waitingUntil: state === "waiting" ? waitingUntil : null,
          progress,
          progressPct: Math.min(100, pct),
          canCancel,
          hasFills: l.filled > 0n,
        };
      }
      const d = describeRule(r, pool, q);
      return {
        ruleId: l.ruleId,
        side: r.buy ? "buy" : "sell",
        title: d.title,
        words: d.words,
        rows: d.rows,
        text: l.text,
        state,
        waitingUntil: state === "waiting" ? waitingUntil : null,
        progress,
        progressPct: Math.min(100, pct),
        canCancel,
        hasFills: l.filled > 0n,
      };
    });
}

/** How a rule's state is said, with the time a waiting rule next may fill. */
export function stateText(item: Pick<RuleItem, "state" | "waitingUntil">): Bilingual {
  switch (item.state) {
    case "active":
      return bi("Active", "진행 중");
    case "waiting": {
      const at = item.waitingUntil === null ? "" : utcText(item.waitingUntil);
      return bi(`Waiting until ${at}`, `${at}까지 대기`);
    }
    case "filled":
      return bi("Filled", "체결 완료");
    case "expired":
      return bi("Expired", "기간 만료");
    case "cancelled":
      return bi("Cancelled", "취소됨");
    case "revoked":
      return bi("Stopped by “Stop every rule”", "“모든 규칙 멈추기”로 중지됨");
  }
}
