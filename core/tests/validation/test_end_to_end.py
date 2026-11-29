"""End-to-end: the whole stack must kill a known-overfit strategy and pass a good one.

Each module is tested in isolation elsewhere. What is tested here is the **pipeline**
— the sequence a real research process actually runs:

    sweep configurations through the ledger
      -> select on purged, embargoed folds
        -> deflate the winner's Sharpe by the counted trial count
          -> ask CSCV whether the selection procedure itself added anything
            -> refuse to report if the sample cannot support the search

and the property that matters is that a bad idea cannot get through all five, while
a good one can.

Every test runs on synthetic data whose honest answer is known by construction.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from daruma_core.validation.deflated_sharpe import (
    DSR_ACCEPT,
    deflated_sharpe_from_ledger,
    deflated_sharpe_ratio,
    minimum_backtest_length,
    required_sharpe_annual,
)
from daruma_core.validation.pbo import cscv
from daruma_core.validation.purged_cv import LabelSpan, PurgedWalkForward, overlap_fraction
from daruma_core.validation.trial_ledger import ResearchFamily, TrialLedger

from .conftest import BARS_PER_YEAR, ROUND_TRIP_COST

# --------------------------------------------------------------------------- #
# A miniature research process
# --------------------------------------------------------------------------- #


def _moving_average_rule(prices: np.ndarray, fast: int, slow: int) -> np.ndarray:
    """Position in {-1, 0, +1} from a two-moving-average crossover, lagged one bar.

    The lag is the point: the position for bar *t* is decided from information
    available at the close of *t-1*, so the rule cannot trade on its own bar.
    """
    s = pd.Series(prices)
    f = s.rolling(fast).mean()
    sl = s.rolling(slow).mean()
    pos = np.sign((f - sl).to_numpy())
    pos = np.nan_to_num(pos, nan=0.0)
    return np.concatenate([[0.0], pos[:-1]])


def _net_returns(prices: np.ndarray, pos: np.ndarray, cost_per_turnover: float) -> np.ndarray:
    """Position x next-bar return, minus cost x |change in position|."""
    bar_ret = np.concatenate([[0.0], np.diff(prices) / prices[:-1]])
    turnover = np.abs(np.diff(np.concatenate([[0.0], pos])))
    net: np.ndarray = pos * bar_ret - cost_per_turnover * turnover
    return net


_DEFAULT_GRID: tuple[tuple[int, int], ...] = tuple((f, s) for f in (3, 5, 8, 13, 21) for s in (34, 55, 89, 144))


def _sweep(
    prices: np.ndarray,
    ledger: TrialLedger,
    cost: float,
    grid: Sequence[tuple[int, int]] = _DEFAULT_GRID,
) -> tuple[np.ndarray, list[tuple[int, int]]]:
    """Run every configuration through the ledger and return the (T, N) matrix."""
    cols: list[np.ndarray] = []
    params: list[tuple[int, int]] = []
    for fast, slow in grid:
        with ledger.trial({"fast": fast, "slow": slow, "cost": cost}) as t:
            r = _net_returns(prices, _moving_average_rule(prices, fast, slow), cost)
            sd = r.std(ddof=0)
            sr = (r.mean() / sd * math.sqrt(BARS_PER_YEAR)) if sd > 0 else 0.0
            t.record(objective=float(sr))
            cols.append(r)
            params.append((fast, slow))
    return np.column_stack(cols), params


def _family(**over: Any) -> ResearchFamily:
    kw: dict[str, Any] = dict(
        boundary="e2e-ma-crossover-v1",
        dataset_hash="synthetic-gbm-seed-0",
        code_hash="test-suite",
        cost_model_hash="zero",
        objective="annualised_sharpe_net_of_fees",
        universe=("SYNTH",),
        split_spec="PurgedWalkForward(6, 60, horizon=1D)",
    )
    kw.update(over)
    return ResearchFamily(**kw)


# --------------------------------------------------------------------------- #
# KILL
# --------------------------------------------------------------------------- #


def test_the_full_stack_kills_a_strategy_overfitted_to_a_random_walk(tmp_path: Path) -> None:
    """20 moving-average rules swept over a **random walk**. Nothing is predictable.

    This is the paper's own experiment in miniature (their version: 8,800
    configurations on 1,000 random-walk prices produced an annualised Sharpe of 1.27
    with a PSR-stat of 2.83 — on pure noise). Every gate must refuse it, and the
    naive statistic each gate replaces must be shown accepting it.
    """
    rng = np.random.default_rng(0)
    prices = 100.0 * np.exp(np.cumsum(rng.standard_normal(1440) * 0.02))

    ledger = TrialLedger.open(tmp_path / "kill.jsonl", family=_family())
    M, _ = _sweep(prices, ledger, cost=0.0)

    n_trials, var_annual, source = ledger.dsr_inputs()
    assert n_trials == M.shape[1] == 20
    assert source.startswith("ledger:")

    # ---- gate 1: the winner looks good, and that is the whole problem ------ #
    sr = M.mean(axis=0) / M.std(axis=0, ddof=0) * math.sqrt(BARS_PER_YEAR)
    best = int(np.argmax(sr))
    winner = M[:, best]

    naive = deflated_sharpe_ratio(winner, n_trials=1, var_trial_sharpe_annual=var_annual, bars_per_year=BARS_PER_YEAR)
    honest = deflated_sharpe_from_ledger(winner, ledger, bars_per_year=BARS_PER_YEAR)

    assert honest.n_trials == 20
    assert honest.dsr is not None and naive.dsr is not None
    assert honest.dsr < naive.dsr, "counting the search must lower the verdict"
    assert honest.passes is False, honest.report()

    # ---- gate 2: CSCV says the selection procedure added nothing ----------- #
    pbo = cscv(M, n_groups=10)
    assert pbo.pbo > 0.15, pbo.report()
    assert not (pbo.first_order_dominance and pbo.second_order_dominance)

    # ---- gate 3: the sample cannot support the search at all --------------- #
    assert honest.sr_annual is not None
    if honest.sr_annual > 0:
        needed = minimum_backtest_length(n_trials, target_sharpe_annual=honest.sr_annual)
        assert needed > honest.years_held, (needed, honest.years_held)

    # ---- gate 4: selection regret under a purged walk-forward -------------- #
    # Selection must happen INSIDE each fold, or nothing has been validated. Picking
    # the winner on the whole sample and then measuring it on a slice of that same
    # sample is not out-of-sample, and comparing those two numbers proves nothing.
    span = LabelSpan.build(np.arange(len(winner)), horizon=1)
    selected_oos, in_sample_best = [], []
    for tr, te in PurgedWalkForward(6, 60, span).split():
        assert overlap_fraction(tr, te, span) == 0.0
        is_sr = M[tr].mean(axis=0) / M[tr].std(axis=0, ddof=0)
        pick = int(np.argmax(is_sr))
        in_sample_best.append(float(is_sr[pick]))
        selected_oos.append(M[te, pick])

    oos = np.concatenate(selected_oos)

    # Recorded honestly, because it is the most instructive number in this file:
    # on this random walk the purged walk-forward OOS Sharpe comes out **positive**
    # (~+1.8 annualised over 360 test bars). A walk-forward is not a significance
    # test — 360 bars is under a year, where the standard error of an annualised
    # Sharpe is about 1.0, so +1.8 is an ordinary draw from nothing. Asserting
    # "OOS must be worse than IS" would have been asserting a coin flip.
    #
    # What must hold is that the *statistics* refuse it anyway. That is the reason
    # the deflation gates outrank the split in this stack.
    oos_verdict = deflated_sharpe_ratio(
        oos,
        n_trials=n_trials,
        var_trial_sharpe_annual=var_annual,
        bars_per_year=BARS_PER_YEAR,
    )
    assert oos_verdict.passes is False, oos_verdict.report()
    assert oos_verdict.min_backtest_years is not None
    assert oos_verdict.min_backtest_years > oos_verdict.years_held


def test_the_cost_penalty_is_proportional_to_turnover(tmp_path: Path) -> None:
    """ "Turnover is the enemy" — as a measurement, not a slogan.

    An earlier draft of this test asserted that the round-trip cost makes *every*
    crossover configuration negative on a random walk. That is false and it is worth recording
    why: slow crossovers barely trade, so a per-turnover fee cannot reach them, and a
    random walk trends by luck often enough to leave several of them positive. The
    honest claim is that the damage scales with turnover, which is what makes a
    turnover throttle a fee-control mechanism.
    """
    rng = np.random.default_rng(1)
    prices = 100.0 * np.exp(np.cumsum(rng.standard_normal(1440) * 0.02))
    grid = tuple((f, s) for f in (3, 5, 8, 13, 21) for s in (34, 55, 89, 144))

    gross_rows: list[float] = []
    net_rows: list[float] = []
    turnover_rows: list[float] = []
    for fast, slow in grid:
        pos = _moving_average_rule(prices, fast, slow)
        turnover = float(np.abs(np.diff(np.concatenate([[0.0], pos]))).sum())
        g = _net_returns(prices, pos, 0.0)
        n = _net_returns(prices, pos, ROUND_TRIP_COST / 2.0)
        gross_rows.append(float(g.mean() / g.std(ddof=0) * math.sqrt(BARS_PER_YEAR)))
        net_rows.append(float(n.mean() / n.std(ddof=0) * math.sqrt(BARS_PER_YEAR)))
        turnover_rows.append(turnover)

    gross_sr, net_sr, turnovers = map(np.asarray, (gross_rows, net_rows, turnover_rows))
    damage = gross_sr - net_sr

    assert (net_sr < gross_sr).all(), "the fee must never improve a result"
    # Measured on this series: corr 0.9999, turnover 29-169 position changes over
    # 1440 bars, Sharpe damage 0.012-0.068, high-turnover half hurt 2.08x the low.
    assert float(np.corrcoef(turnovers, damage)[0, 1]) > 0.99, "damage tracks turnover"
    assert damage.max() > 0.05, damage.max()
    order = np.argsort(turnovers)
    slow_half, fast_half = order[:10], order[10:]
    assert damage[fast_half].mean() > 2.0 * damage[slow_half].mean()
    # And the fee alone pushes configurations from profitable to unprofitable.
    assert int((net_sr < 0).sum()) > int((gross_sr < 0).sum())


def test_cost_can_flip_a_verdict_that_looked_like_an_edge(tmp_path: Path) -> None:
    """The break-even that every reported Sharpe should be printed next to.

    A daily-rebalanced strategy with a genuine gross edge large enough to clear the
    DSR at 200 trials, priced at a 12 bps round trip, drops below the
    hurdle. Same data, same search, one honest constant.
    """
    n = 1440
    var_annual, n_trials = 0.25, 200
    hurdle = required_sharpe_annual(
        n_obs=n,
        n_trials=n_trials,
        var_trial_sharpe_annual=var_annual,
        bars_per_year=BARS_PER_YEAR,
    )

    rng = np.random.default_rng(2)
    z = rng.standard_normal(n)
    z = (z - z.mean()) / z.std(ddof=0)
    daily_vol = 0.02
    gross = z * daily_vol + (hurdle * 1.10) / math.sqrt(BARS_PER_YEAR) * daily_vol
    net = gross - ROUND_TRIP_COST  # one full round trip per bar

    passed = deflated_sharpe_ratio(
        gross,
        n_trials=n_trials,
        var_trial_sharpe_annual=var_annual,
        bars_per_year=BARS_PER_YEAR,
    )
    failed = deflated_sharpe_ratio(
        net, n_trials=n_trials, var_trial_sharpe_annual=var_annual, bars_per_year=BARS_PER_YEAR
    )

    assert passed.dsr is not None and failed.dsr is not None
    assert passed.dsr > DSR_ACCEPT, passed.dsr
    assert failed.dsr < DSR_ACCEPT, failed.dsr
    # And the size of the effect, stated: the fee costs more than a whole Sharpe unit.
    assert passed.sr_annual is not None and failed.sr_annual is not None
    assert passed.sr_annual - failed.sr_annual > 1.0


# --------------------------------------------------------------------------- #
# ACCEPT
# --------------------------------------------------------------------------- #


def test_the_full_stack_passes_a_strategy_with_a_real_cost_surviving_edge(tmp_path: Path) -> None:
    """A validator that rejects everything has no power and would talk us out of a
    real result. Plant an edge big enough to survive the fee and the deflation, and
    assert that every gate lets it through.

    The price series carries a genuine, persistent momentum component, so the
    crossover rule is measuring something real rather than fitting noise.
    """
    rng = np.random.default_rng(3)
    n = 1440
    # An AR(1) drift the crossover can actually track, plus idiosyncratic noise.
    drift = np.zeros(n)
    for i in range(1, n):
        drift[i] = 0.985 * drift[i - 1] + rng.standard_normal() * 0.006
    prices = 100.0 * np.exp(np.cumsum(drift + rng.standard_normal(n) * 0.004))

    ledger = TrialLedger.open(tmp_path / "good.jsonl", family=_family(dataset_hash="ar1"))
    M, _ = _sweep(prices, ledger, cost=ROUND_TRIP_COST / 2.0)

    ledger.dsr_inputs()
    sr = M.mean(axis=0) / M.std(axis=0, ddof=0) * math.sqrt(BARS_PER_YEAR)
    winner = M[:, int(np.argmax(sr))]

    honest = deflated_sharpe_from_ledger(winner, ledger, bars_per_year=BARS_PER_YEAR)
    assert honest.status == "ok"
    assert honest.dsr is not None and honest.min_backtest_years is not None
    assert honest.dsr > DSR_ACCEPT, honest.report()
    assert honest.passes is True, honest.report()
    assert honest.min_backtest_years < honest.years_held

    pbo = cscv(M, n_groups=10)
    assert pbo.pbo < 0.10, pbo.report()
    assert pbo.prob_oos_loss < 0.10

    # Purged, embargoed out-of-sample must keep the edge, not just the in-sample fit.
    span = LabelSpan.build(np.arange(n), horizon=1)
    cv = PurgedWalkForward(6, 60, span)
    oos = np.concatenate([winner[te] for _, te in cv.split()])
    oos_sr = oos.mean() / oos.std(ddof=0) * math.sqrt(BARS_PER_YEAR)
    assert oos_sr > 1.0, oos_sr
    for tr, te in cv.split():
        assert overlap_fraction(tr, te, span) == 0.0


def test_the_two_verdicts_come_from_the_same_code_path(tmp_path: Path) -> None:
    """Kill and accept must differ only in the data, never in the pipeline.

    If the accepting run used different settings from the rejecting run, neither
    result would mean anything. This runs one function twice.
    """

    def verdict(prices: np.ndarray, tag: str) -> bool:
        led = TrialLedger.open(tmp_path / f"{tag}.jsonl", family=_family(dataset_hash=tag))
        M, _ = _sweep(prices, led, cost=ROUND_TRIP_COST / 2.0)
        sr = M.mean(axis=0) / M.std(axis=0, ddof=0) * math.sqrt(BARS_PER_YEAR)
        res = deflated_sharpe_from_ledger(M[:, int(np.argmax(sr))], led, bars_per_year=BARS_PER_YEAR)
        return bool(res.passes) and cscv(M, n_groups=10).pbo < 0.10

    rng = np.random.default_rng(4)
    n = 1440
    noise_prices = 100.0 * np.exp(np.cumsum(rng.standard_normal(n) * 0.02))

    drift = np.zeros(n)
    for i in range(1, n):
        drift[i] = 0.985 * drift[i - 1] + rng.standard_normal() * 0.006
    edge_prices = 100.0 * np.exp(np.cumsum(drift + rng.standard_normal(n) * 0.004))

    assert verdict(noise_prices, "noise") is False
    assert verdict(edge_prices, "edge") is True
