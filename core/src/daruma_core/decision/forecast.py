"""The odds the agent states with each decision, measured rather than set (independent audit, 2026-12-02: every decision
had stated a fixed 60%).

The book settles a claim of the form "the pool's average ends at least ``distance`` ticks past where it stood, after
``horizon`` seconds" (``DecisionBook.reveal`` and ``settle``; a tie counts as false). The odds of that claim are read
from the pool's own history: the pool's 300-second mean tick sampled every ``step`` seconds back over ``span`` seconds,
read from the archive node at each past block, and for every pair of samples ``horizon`` apart, whether the later one
stood at least ``distance`` ticks past the earlier on the claim's side. With ``k`` such moves out of ``n`` pairs the
odds are ``(k + 1) / (n + 2)``: Laplace's rule, so a short or flat history never states certainty either way.

The samples are kept in a file beside the record and only the points not yet read are read again, so a decision
costs one or two reads of the chain once the history is built. Every input is a chain read at a named block, so the
odds can be recomputed by anyone with an archive node (``samples`` lists them).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from daruma_core.chain.reader import Rpc, mean_tick

BPS = 10_000
SAMPLE_WINDOW_S = 300
"""The average each sample reads: the same 300-second window the claim's level is set from (``spine.run``)."""
BLOCK_TIME_S = 2
"""HSK Chain makes a block every 2 seconds (research/hsk/HSK_FACTS.md)."""
MIN_PAIRS = 24
"""Fewer pairs than this and the history says too little: the odds are stated as even (50%) and the decision says so."""


@dataclass(frozen=True)
class Odds:
    prob_bps: int
    moves: int
    """Pairs whose later sample stood at least ``distance`` ticks past the earlier, on the claim's side."""
    pairs: int
    distance: int
    horizon_s: int
    step_s: int
    span_s: int
    first_block: int | None
    last_block: int | None

    def sentence(self, above: bool) -> str:
        side = "above" if above else "below"
        if self.pairs < MIN_PAIRS:
            return (f"Odds stated as even: only {self.pairs} pairs of the pool's history {self.horizon_s} s apart "
                    f"were readable, fewer than {MIN_PAIRS}.")  # fmt: skip
        return (f"Odds {self.prob_bps / 100:.2f}%: in the pool's last {self.span_s // 3600} h, its 5-minute average "
                f"ended at least {self.distance} ticks {side} where it stood {self.moves} times in {self.pairs} "
                f"({self.horizon_s} s apart), counted as (k + 1) / (n + 2).")  # fmt: skip


def odds_of(samples: dict[int, int], *, horizon_s: int, step_s: int, distance: int, up: bool, span_s: int) -> Odds:
    """The odds of a ``distance``-tick move ``up`` (or down) in the tick over ``horizon_s``, from ``samples`` (block
    number to mean tick, ``step_s`` apart). Pure: the same samples always give the same odds."""
    lag = max(1, round(horizon_s / step_s))
    blocks = sorted(samples)
    step_blocks = step_s // BLOCK_TIME_S
    moves = pairs = 0
    for b in blocks:
        later = b + lag * step_blocks
        if later not in samples:
            continue
        pairs += 1
        delta = samples[later] - samples[b]
        if (delta if up else -delta) >= distance:
            moves += 1
    prob = BPS // 2 if pairs < MIN_PAIRS else (moves + 1) * BPS // (pairs + 2)
    return Odds(prob, moves, pairs, distance, horizon_s, step_s, span_s, blocks[0] if blocks else None,
                blocks[-1] if blocks else None)  # fmt: skip


@dataclass
class History:
    """The pool's sampled mean ticks, kept in ``path`` and read again only where missing."""

    rpc: Rpc
    pool: str
    path: Path
    step_s: int = 600
    span_s: int = 7 * 86_400
    max_reads: int = 1_200
    """At most this many reads per refresh: the first build of a week at ten-minute steps is 1,008 reads, about six
    minutes at the core's pace; later refreshes read the few new points."""

    def load(self) -> dict[int, int]:
        if not self.path.exists():
            return {}
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        if raw.get("pool", "").lower() != self.pool.lower() or raw.get("stepS") != self.step_s:
            return {}
        return {int(b): int(t) for b, t in raw["samples"].items()}

    def refresh(self, head: int) -> dict[int, int]:
        """The samples from ``span_s`` before ``head`` up to it, on blocks that are multiples of the step (so every
        refresh lands on the same blocks and the cache stays valid); missing points read from the archive node."""
        step_blocks = self.step_s // BLOCK_TIME_S
        last = head - head % step_blocks
        first = max(step_blocks, last - self.span_s // BLOCK_TIME_S)
        have = {b: t for b, t in self.load().items() if first <= b <= last}
        reads = 0
        for b in range(last, first - 1, -step_blocks):  # newest first: a cut-short refresh still has the recent past
            if b in have:
                continue
            if reads >= self.max_reads:
                break
            reads += 1
            t = mean_tick(self.rpc, self.pool, SAMPLE_WINDOW_S, b)
            if t is not None:  # no history at that block (or the read failed): left out, tried again next time
                have[b] = t
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"pool": self.pool, "stepS": self.step_s, "windowS": SAMPLE_WINDOW_S,
                                   "samples": {str(b): t for b, t in sorted(have.items())}}) + "\n",
                       encoding="utf-8", newline="\n")  # fmt: skip
        tmp.replace(self.path)
        return have

    def odds(self, head: int, *, horizon_s: int, distance: int, up: bool) -> Odds:
        return odds_of(self.refresh(head), horizon_s=horizon_s, step_s=self.step_s, distance=distance, up=up,
                       span_s=self.span_s)  # fmt: skip
