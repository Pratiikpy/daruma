/**
 * Return since start and max drawdown for the desk (PRODUCT 4.4 tiles), from the vault's value read at past blocks and
 * the money put in or taken out between them. Money moved by the owner is not performance: the return is
 * time-weighted (each period's growth is its closing value less what was added in it, over its opening value), so a
 * deposit never reads as a gain or a withdrawal as a loss. Beside it, doing nothing (holding the quote token) returns
 * exactly zero in the quote token's terms.
 */

export interface Sample {
  readonly block: bigint;
  readonly time: number;
  /** The vault's value at this block in quote units; null when it could not be valued then (no TWAP). */
  readonly value: bigint | null;
}

export interface Flow {
  readonly block: bigint;
  /**
   * In quote units: positive put in, negative taken out. Null when the token moved is not the quote token and the
   * pool that would value it is no longer listed: its worth is unknown, and is never taken as zero.
   */
  readonly amount: bigint | null;
}

export interface Performance {
  /** Growth of one unit put in at the start, in basis points; null with fewer than two usable readings. */
  readonly returnBps: number | null;
  /** The deepest fall from a high of that growth, in basis points (zero or positive), with when it bottomed. */
  readonly maxDrawdownBps: number | null;
  readonly troughTime: number | null;
  /** Readings the figures rest on, out of those taken. */
  readonly used: number;
  readonly taken: number;
  readonly firstTime: number | null;
  /** What was put in less what was taken out, in quote units, over the flows that could be valued. */
  readonly netIn: bigint;
  /**
   * How many deposits or withdrawals could not be valued. Any makes the time-weighted figures unknowable (money moved
   * by the owner would read as gain or loss), so they are null rather than computed on a guess.
   */
  readonly unvaluedFlows: number;
}

const SCALE = 10n ** 18n;

export function performance(samples: readonly Sample[], flows: readonly Flow[]): Performance {
  const ordered = [...samples].sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));
  const netIn = flows.reduce((s, f) => s + (f.amount ?? 0n), 0n);
  const unvaluedFlows = flows.filter((f) => f.amount === null).length;
  let index = SCALE;
  let peak = SCALE;
  let worst = 0n;
  let troughTime: number | null = null;
  let prev: Sample | null = null;
  let used = 0;
  let firstTime: number | null = null;
  for (const s of ordered) {
    if (s.value === null) continue;
    if (prev === null || prev.value === null || prev.value === 0n) {
      // the series starts (or restarts) at the first reading with money in the vault
      if (s.value > 0n) {
        prev = s;
        used += 1;
        firstTime ??= s.time;
      }
      continue;
    }
    const added = flows
      .filter((f) => f.block > (prev as Sample).block && f.block <= s.block)
      .reduce((sum, f) => sum + (f.amount ?? 0n), 0n);
    const grown = s.value - added;
    index = (index * grown) / prev.value;
    if (index > peak) peak = index;
    const dd = peak === 0n ? 0n : ((peak - index) * 10_000n * SCALE) / peak / SCALE;
    if (dd > worst) {
      worst = dd;
      troughTime = s.time;
    }
    prev = s;
    used += 1;
  }
  const enough = used >= 2 && unvaluedFlows === 0;
  return {
    returnBps: enough ? Number(((index - SCALE) * 10_000n) / SCALE) : null,
    maxDrawdownBps: enough ? Number(worst) : null,
    troughTime: enough ? troughTime : null,
    used,
    taken: samples.length,
    firstTime,
    netIn,
    unvaluedFlows,
  };
}

/** Evenly spaced blocks from `from` to `to`, both included, `n` of them (at least two when the span allows). */
export function sampleBlocks(from: bigint, to: bigint, n: number): bigint[] {
  if (to <= from) return [to];
  const steps = BigInt(Math.max(1, n - 1));
  const out: bigint[] = [];
  for (let i = 0n; i <= steps; i++) out.push(from + ((to - from) * i) / steps);
  return [...new Set(out)];
}

/**
 * Blocks on a fixed grid from `from`: a power-of-two spacing, the smallest that keeps at most `max` of them before
 * `to`, then `to` itself. The grid stays the same block after block (until the spacing doubles), so a reading taken at
 * a past block is read once and kept, and only the latest is new.
 */
export function gridBlocks(from: bigint, to: bigint, max: number): bigint[] {
  if (to <= from) return [to];
  const span = to - from;
  let step = 1n;
  while (span / step > BigInt(Math.max(1, max - 1))) step *= 2n;
  const out: bigint[] = [];
  for (let b = from; b < to; b += step) out.push(b);
  out.push(to);
  return out;
}
