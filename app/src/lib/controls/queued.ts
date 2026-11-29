/**
 * Changes the owner has queued and the vault has not applied yet (PRD C5'): a looser mandate, or a pool to list or list
 * again. Each is shown with what it changes and when, in the state the vault would find it in now, so the app offers
 * only what the vault would accept: Apply once ready and within its window (anyone may), Cancel at any time (the owner
 * or the guardian). The rules are the vault's own (`contracts/src/libraries/VaultAdmin.sol`).
 */
import { encodeFunctionData, type Address, type Hex } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import { FIELDS, looserFields, type Field, type Mandate } from "./mandate";
import type { Bilingual, Change } from "./proposal";

/** `VaultAdmin.APPLY_WINDOW`: a queued change not applied within this long after it is ready can no longer be. */
export const APPLY_WINDOW_S = 7 * 86_400;

export type QueuedState = "waiting" | "ready" | "expired" | "superseded";

export interface QueuedFacts {
  readonly now: number;
  readonly mandate: Mandate;
  readonly queuedMandate: { readonly mandate: Mandate; readonly at: number } | null;
  readonly queuedPool: {
    readonly pool: Address;
    readonly symbol: string | null;
    readonly minLiquidity: bigint;
    readonly at: number;
  } | null;
}

export interface QueuedCall {
  readonly to: Address;
  readonly data: Hex;
}

export type Queued =
  | {
      readonly kind: "mandate";
      readonly version: bigint;
      readonly changes: readonly Change[];
      readonly readyAt: number;
      readonly expiresAt: number;
      readonly state: QueuedState;
      readonly apply: QueuedCall;
      readonly cancel: QueuedCall;
    }
  | {
      readonly kind: "pool";
      readonly pool: Address;
      readonly symbol: string | null;
      readonly readyAt: number;
      readonly expiresAt: number;
      readonly state: Exclude<QueuedState, "superseded">;
      readonly apply: QueuedCall;
      readonly cancel: QueuedCall;
    };

function timing(at: number, now: number): Exclude<QueuedState, "superseded"> {
  if (now < at) return "waiting";
  return now > at + APPLY_WINDOW_S ? "expired" : "ready";
}

const call = (
  vault: Address,
  functionName: "applyLoosening" | "cancelLoosening" | "applyPool" | "cancelPool",
): QueuedCall => ({
  to: vault,
  data: encodeFunctionData({ abi: mandateVaultAbi, functionName }),
});

/** Everything queued on the vault now, in the order the owner would read it. */
export function queuedChanges(f: QueuedFacts, vault: Address): Queued[] {
  const out: Queued[] = [];
  const q = f.queuedMandate;
  if (q !== null) {
    const loose = new Set(looserFields(q.mandate, f.mandate));
    const changes: Change[] = FIELDS.filter((x: Field) => q.mandate[x] !== f.mandate[x]).map((x) => ({
      field: x,
      from: f.mandate[x],
      to: q.mandate[x],
      looser: loose.has(x),
    }));
    // a later change by the owner leaves this one behind: the vault would refuse to apply it, but it can be cleared
    const state: QueuedState = q.mandate.version <= f.mandate.version ? "superseded" : timing(q.at, f.now);
    out.push({
      kind: "mandate",
      version: q.mandate.version,
      changes,
      readyAt: q.at,
      expiresAt: q.at + APPLY_WINDOW_S,
      state,
      apply: call(vault, "applyLoosening"),
      cancel: call(vault, "cancelLoosening"),
    });
  }
  const p = f.queuedPool;
  if (p !== null) {
    out.push({
      kind: "pool",
      pool: p.pool,
      symbol: p.symbol,
      readyAt: p.at,
      expiresAt: p.at + APPLY_WINDOW_S,
      state: timing(p.at, f.now),
      apply: call(vault, "applyPool"),
      cancel: call(vault, "cancelPool"),
    });
  }
  return out;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

/** When, in words: an absolute UTC time, and how long from now. */
export function whenText(at: number, now: number): Bilingual {
  const iso = new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const d = Math.abs(at - now);
  const span =
    d >= 86_400
      ? [Math.round(d / 86_400), "day", "일"]
      : d >= 3_600
        ? [Math.round(d / 3_600), "hour", "시간"]
        : [Math.max(1, Math.round(d / 60)), "minute", "분"];
  const [n, en, ko] = span as [number, string, string];
  const enSpan = `${n} ${en}${n === 1 ? "" : "s"}`;
  return at >= now
    ? bi(`${iso}, in ${enSpan}`, `${iso}, ${n}${ko} 뒤`)
    : bi(`${iso}, ${enSpan} ago`, `${iso}, ${n}${ko} 전`);
}

/** One line on where a queued change stands, and what can be done with it. */
export function stateText(q: Queued, now: number): Bilingual {
  switch (q.state) {
    case "waiting":
      return bi(
        `Can be applied from ${whenText(q.readyAt, now).en}. You can cancel it until then.`,
        `${whenText(q.readyAt, now).ko}부터 적용할 수 있습니다. 그전까지 취소할 수 있습니다.`,
      );
    case "ready":
      return bi(
        `Ready. It can be applied until ${whenText(q.expiresAt, now).en}.`,
        `준비됐습니다. ${whenText(q.expiresAt, now).ko}까지 적용할 수 있습니다.`,
      );
    case "expired":
      return bi(
        "Its seven days to be applied have passed; the vault will not apply it. Cancel it to clear it.",
        "적용 가능한 7일이 지나 금고가 적용하지 않습니다. 취소해서 정리하세요.",
      );
    case "superseded":
      return bi(
        "A later change replaced the limits it was made for; the vault will not apply it. Cancel it to clear it.",
        "이후 변경이 한도를 바꿔 금고가 적용하지 않습니다. 취소해서 정리하세요.",
      );
  }
}
