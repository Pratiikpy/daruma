"""The odds a decision states, measured from the pool's own history (independent audit 2026-12-02: they were a fixed
60%). Counted moves at the claim's distance over its horizon, Laplace's rule, even odds on too little history, and a
cache that reads only the points it lacks."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from daruma_core.decision import forecast
from daruma_core.decision.forecast import BPS, MIN_PAIRS, History, odds_of

STEP = 600
STEP_BLOCKS = STEP // forecast.BLOCK_TIME_S


def series(ticks: list[int], start: int = 1_000 * STEP_BLOCKS) -> dict[int, int]:
    return {start + i * STEP_BLOCKS: t for i, t in enumerate(ticks)}


def test_counts_each_move_at_the_distance_over_the_horizon() -> None:
    # 40 samples: the tick rises 40 ticks every sixth step and stays flat otherwise; horizon 3600 s is 6 steps
    ticks = [(i // 6) * 40 for i in range(40)]
    o = odds_of(series(ticks), horizon_s=3600, step_s=STEP, distance=30, up=True, span_s=86_400)
    assert o.pairs == 34, "every sample with one 6 steps later"
    assert o.moves == 34, "6 steps later is always one 40-tick rise: past 30"
    assert o.prob_bps == (34 + 1) * BPS // (34 + 2)
    down = odds_of(series(ticks), horizon_s=3600, step_s=STEP, distance=30, up=False, span_s=86_400)
    assert down.moves == 0 and down.prob_bps == BPS // 36, "never down: Laplace keeps it above zero"


def test_a_tie_at_the_distance_counts_and_one_tick_short_does_not() -> None:
    at = odds_of(series([0] * 30 + [30] * 30), horizon_s=600, step_s=STEP, distance=30, up=True, span_s=86_400)
    short = odds_of(series([0] * 30 + [29] * 30), horizon_s=600, step_s=STEP, distance=30, up=True, span_s=86_400)
    assert (at.moves, short.moves) == (1, 0)


def test_too_little_history_states_even_odds_and_says_why() -> None:
    o = odds_of(series([0, 50, 0, 50]), horizon_s=600, step_s=STEP, distance=30, up=True, span_s=86_400)
    assert o.pairs < MIN_PAIRS and o.prob_bps == BPS // 2
    assert "Odds stated as even" in o.sentence(True)


def test_the_sentence_names_the_count_and_the_rule() -> None:
    o = odds_of(series([0] * 60), horizon_s=3600, step_s=STEP, distance=30, up=False, span_s=7 * 86_400)
    s = o.sentence(False)
    assert "0 times in 54" in s and "below" in s and "(k + 1) / (n + 2)" in s
    assert o.prob_bps == BPS // 56


class Rpc:
    def __init__(self, ticks: dict[int, int | None]) -> None:
        self.ticks = ticks
        self.read: list[int] = []


def test_the_history_reads_only_the_points_it_lacks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    reads: list[int] = []

    def fake_mean_tick(rpc: Any, pool: str, window: int, block: int) -> int | None:
        assert window == forecast.SAMPLE_WINDOW_S
        reads.append(block)
        return None if block == 6 * STEP_BLOCKS else block // STEP_BLOCKS

    monkeypatch.setattr(forecast, "mean_tick", fake_mean_tick)
    h = History(Rpc({}), "0xpool", tmp_path / "history.json", step_s=STEP, span_s=10 * STEP)  # type: ignore[arg-type]
    head = 20 * STEP_BLOCKS + 7
    first = h.refresh(head)
    assert sorted(first) == [b * STEP_BLOCKS for b in range(10, 21) if b != 6], "newest first, a failed read left out"
    assert reads[0] == 20 * STEP_BLOCKS
    reads.clear()
    second = h.refresh(head + STEP_BLOCKS)
    assert reads == [21 * STEP_BLOCKS], "one new point read; the rest from the file"
    assert 21 * STEP_BLOCKS in second and 10 * STEP_BLOCKS not in second, "the window moved on by one step"


def test_a_history_kept_for_another_pool_is_not_used(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(forecast, "mean_tick", lambda *a: 5)
    path = tmp_path / "history.json"
    History(Rpc({}), "0xa", path, step_s=STEP, span_s=2 * STEP).refresh(10 * STEP_BLOCKS)  # type: ignore[arg-type]
    assert History(Rpc({}), "0xb", path, step_s=STEP, span_s=2 * STEP).load() == {}  # type: ignore[arg-type]
