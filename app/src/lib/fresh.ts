/**
 * Whether the page's reading of HSK Chain is fresh: the stream is live, its last read did not fail, and the block it
 * shows is no older than a few blocks' time. One rule for every place that asks: the live card greys its figures, the
 * strip turns its dot red, and the queued changes stop asking the chain, all at the same moment.
 */
export const STALE_AFTER_S = 30;

export function isFresh(
  card: { readonly blockTime: number } | null,
  status: string,
  error: string | null,
  nowS: number,
): boolean {
  return card !== null && status === "live" && error === null && Math.max(0, nowS - card.blockTime) <= STALE_AFTER_S;
}
