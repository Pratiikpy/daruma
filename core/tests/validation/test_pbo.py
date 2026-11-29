"""Tests for :mod:`validation.pbo`.

CSCV is deterministic — running it twice on the same matrix gives the same φ — so
every assertion here is exact rather than probabilistic, except where the point of
the test is that φ itself is noisy.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pytest

from daruma_core.validation.pbo import (
    cscv,
    max_selection_window,
    n_combinations,
    pbo_null_distribution,
)

from .conftest import make_trial_matrix, requires_purgedcv

# S=10 gives C(10,5)=252 combinations: enough for a stable phi, fast enough for CI.
FAST_S = 10


# --------------------------------------------------------------------------- #
# Constants
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("s,expected", [(12, 924), (16, 12_870), (24, 2_704_156), (10, 252)])
def test_combination_counts(s: int, expected: int) -> None:
    assert n_combinations(s) == expected


def test_the_paper_prints_the_wrong_value_for_c_16_8() -> None:
    """The paper prints ``C(16,8) = 12,780``, twice. The true value is 12,870.

    Checked against the printed page, so it is not an OCR artefact. Pinned here
    because a reader who trusts the paper over the arithmetic will "fix" our code to
    match it.
    """
    assert n_combinations(16) == 12_870
    assert n_combinations(16) != 12_780
    assert math.comb(16, 8) == 12_870


def test_max_selection_window_enforces_the_t_over_2_rule() -> None:
    """T must be **double** the sample used to choose a configuration.

    At T = 1440 daily bars, an honest CSCV may select on at most 720.
    """
    assert max_selection_window(1440) == 720
    assert max_selection_window(1000) == 500


@pytest.mark.parametrize("bad", [11, 0, -4, 7])
def test_odd_or_non_positive_group_counts_are_rejected(bad: int) -> None:
    with pytest.raises(ValueError, match="positive even integer"):
        n_combinations(bad)


# --------------------------------------------------------------------------- #
# KILL: pure noise
# --------------------------------------------------------------------------- #


def test_pure_noise_configs_produce_a_high_pbo() -> None:
    """The honest answer on noise is "selection adds nothing", and PBO says so.

    The paper's own random-walk example: 8,800 configurations, annualised Sharpe of
    the winner **1.27**, PSR-stat 2.83 (implying under 1% chance the true Sharpe is
    negative) — and **PBO 55% with 53% of OOS Sharpes negative**. Our reproduction of
    that shape, at 50 noise configs: PBO ~0.51 with ~60% of OOS Sharpes negative.
    """
    M = make_trial_matrix(n_obs=1000, n_configs=50, seed=7)
    res = cscv(M, n_groups=16)

    assert res.pbo > 0.35, res.pbo
    assert res.frac_is_positive == 1.0, "the IS winner is always positive, by definition"
    assert res.frac_oos_negative > 0.4, res.frac_oos_negative
    assert res.first_order_dominance is False
    assert res.second_order_dominance is False
    assert res.n_combinations == 12_870
    assert res.n_obs_used == 992 and res.n_obs_dropped == 8


@pytest.mark.parametrize("seed", range(6))
def test_noise_never_produces_the_full_signature_of_a_real_edge(seed: int) -> None:
    """Not "phi is high" — phi alone is too noisy to assert, which is the finding.

    The honest discriminator is the **conjunction** of the paper's four outputs.
    A real edge shows phi = 0 AND zero probability of an out-of-sample loss AND both
    orders of stochastic dominance. Noise never shows all four at once, at any seed,
    even when a lucky draw pushes phi down.
    """
    res = cscv(make_trial_matrix(n_obs=800, n_configs=30, seed=seed), n_groups=FAST_S)
    signature = res.pbo == 0.0 and res.prob_oos_loss == 0.0 and res.first_order_dominance and res.second_order_dominance
    assert not signature, (seed, res.report())


@pytest.mark.parametrize("seed", range(4))
def test_correlated_noise_configs_are_also_caught(seed: int) -> None:
    """A parameter sweep produces near-identical columns, not independent ones.

    Correlated noise is the realistic null, and PBO must not be fooled by it.
    """
    M = make_trial_matrix(n_obs=800, n_configs=30, seed=seed, correlation=0.8)
    res = cscv(M, n_groups=FAST_S)
    assert res.pbo > 0.15, (seed, res.pbo)


# --------------------------------------------------------------------------- #
# ACCEPT: a planted edge
# --------------------------------------------------------------------------- #


def test_a_planted_edge_collapses_the_pbo_to_zero() -> None:
    """No power means no use. One column with a real drift must be found."""
    M = make_trial_matrix(n_obs=1000, n_configs=50, seed=7, planted_edge=0.25)
    res = cscv(M, n_groups=16)

    assert res.pbo == 0.0, res.pbo
    assert res.prob_oos_loss == 0.0
    assert res.first_order_dominance is True
    assert res.second_order_dominance is True
    assert res.sd2_min >= 0.0
    # And it must pick the right column every single time.
    assert set(res.is_best_config.tolist()) == {0}


def test_pbo_falls_as_the_planted_edge_grows() -> None:
    """The trend must be right; a single small step need not be, and is not.

    At a planted edge of 0.05 the "edge" is barely distinguishable from the best of
    29 noise columns, so phi can rise. That is a property of the estimator at a
    weak signal, not a bug, and pretending otherwise would be the kind of
    monotonicity claim this package exists to refuse.
    """
    edges = [0.0, 0.05, 0.10, 0.25, 0.50]
    phis = [
        cscv(
            make_trial_matrix(n_obs=800, n_configs=30, seed=1, planted_edge=(e if e else None)),
            n_groups=FAST_S,
        ).pbo
        for e in edges
    ]
    assert phis[0] > 0.3, phis
    # Both the strong edges saturate at exactly zero — the statistic floors out
    # once one column dominates every split, so the last step is <=, not <.
    assert phis[-1] == 0.0 and phis[-2] == 0.0, phis
    assert phis[-2] < phis[1], phis
    assert float(np.corrcoef(edges, phis)[0, 1]) < -0.75, phis


def test_the_ordering_is_the_actual_discriminator() -> None:
    """Absolute phi is not quotable; the *contrast* is."""
    kwargs = dict(n_obs=800, n_configs=30, seed=2)
    weak = cscv(make_trial_matrix(**kwargs, planted_edge=0.02), n_groups=FAST_S).pbo
    strong = cscv(make_trial_matrix(**kwargs, planted_edge=0.40), n_groups=FAST_S).pbo
    assert strong < weak


# --------------------------------------------------------------------------- #
# The trap
# --------------------------------------------------------------------------- #


def test_degradation_slope_is_not_an_overfit_measure() -> None:
    """``purgedcv`` documents its equivalent backwards; we reproduce the truth.

    Its docstring says *"< 0 means in-sample strength predicts out-of-sample
    weakness (severe overfit)"*. Because the two halves are complementary, the slope
    goes to **-1 precisely when the edge is real**. So a strongly negative slope with
    a zero PBO is the *good* case, and reading the slope as an overfit signal
    inverts the verdict.
    """
    noise = cscv(make_trial_matrix(n_obs=1000, n_configs=50, seed=7), n_groups=FAST_S)
    edge = cscv(make_trial_matrix(n_obs=1000, n_configs=50, seed=7, planted_edge=0.4), n_groups=FAST_S)

    assert edge.pbo == 0.0 and noise.pbo > 0.3
    # The "more overfit" reading of the slope is exactly backwards:
    assert edge.degradation_slope < noise.degradation_slope
    assert edge.degradation_slope < -0.9
    assert edge.degradation_r2 > 0.95
    assert "NOT an overfit measure" in edge.report()


def test_phi_null_band_is_far_too_wide_to_use_the_papers_reject_line() -> None:
    """The paper's φ > 0.05 line is unreachable at realistic config counts.

    On 20 pure-noise configs and n=480 the band spans roughly **0.1-0.9** with a
    median near 0.5 across seeds. A single φ of 0.4 or 0.7 is inside the noise band
    and means nothing on its own.
    """
    null = pbo_null_distribution(n_obs=480, n_configs=20, n_groups=FAST_S, n_reps=10, seed=1)
    assert null.min() > 0.05, "if the null cleared 0.05 the paper's line would be usable"
    assert 0.3 < float(np.median(null)) < 0.75
    assert null.max() - null.min() > 0.2, "the band must be visibly wide"


def test_null_distribution_is_reproducible() -> None:
    a = pbo_null_distribution(n_obs=300, n_configs=15, n_groups=FAST_S, n_reps=4, seed=3)
    b = pbo_null_distribution(n_obs=300, n_configs=15, n_groups=FAST_S, n_reps=4, seed=3)
    assert np.array_equal(a, b)


# --------------------------------------------------------------------------- #
# Mechanics
# --------------------------------------------------------------------------- #


def test_row_order_is_load_bearing() -> None:
    """CSCV survives serial correlation *because* it never shuffles rows.

    Shuffling changes group membership and therefore the answer — which is the
    property that makes CSCV different from a bootstrap.
    """
    M = make_trial_matrix(n_obs=600, n_configs=20, seed=4)
    a = cscv(M, n_groups=FAST_S).pbo
    rng = np.random.default_rng(0)
    b = cscv(M[rng.permutation(M.shape[0])], n_groups=FAST_S).pbo
    assert a != b


def test_cscv_is_deterministic() -> None:
    M = make_trial_matrix(n_obs=600, n_configs=20, seed=5)
    r1, r2 = cscv(M, n_groups=FAST_S), cscv(M, n_groups=FAST_S)
    assert r1.pbo == r2.pbo
    assert np.array_equal(r1.logits, r2.logits)


def test_the_moment_accumulation_fast_path_equals_the_generic_path() -> None:
    """The optimisation must be exact, not approximate."""

    def slow_sharpe(block: np.ndarray) -> np.ndarray:
        mean = block.mean(axis=0)
        sd = block.std(axis=0, ddof=0)
        out: np.ndarray = np.zeros_like(mean)
        ok = sd > 0
        out[ok] = mean[ok] / sd[ok]
        return out

    M = make_trial_matrix(n_obs=600, n_configs=25, seed=6)
    fast = cscv(M, n_groups=FAST_S, metric="sharpe")
    slow = cscv(M, n_groups=FAST_S, metric=slow_sharpe)
    assert fast.pbo == slow.pbo
    np.testing.assert_allclose(fast.logits, slow.logits, rtol=1e-9, atol=1e-12)
    np.testing.assert_allclose(fast.oos_performance, slow.oos_performance, rtol=1e-9, atol=1e-12)


def test_relative_ranks_stay_strictly_inside_the_unit_interval() -> None:
    """``omega = rank/(N+1)`` can never be 0 or 1, so the logit is always finite."""
    res = cscv(make_trial_matrix(n_obs=600, n_configs=20, seed=8), n_groups=FAST_S)
    assert res.relative_ranks.min() > 0.0 and res.relative_ranks.max() < 1.0
    assert np.all(np.isfinite(res.logits))
    assert res.pbo == pytest.approx(float(np.mean(res.logits < 0.0)))


def test_granularity_flag_fires_below_ten_configs() -> None:
    """The paper: *"if the investor is sensitive to φ < 1/10 ... N >> 10"*."""
    small = cscv(make_trial_matrix(n_obs=400, n_configs=6, seed=9), n_groups=FAST_S)
    assert small.granularity_ok is False
    assert "logit granularity too coarse" in small.report()
    big = cscv(make_trial_matrix(n_obs=400, n_configs=40, seed=9), n_groups=FAST_S)
    assert big.granularity_ok is True


# --------------------------------------------------------------------------- #
# Guards
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "kwargs,match",
    [
        (dict(n_groups=11), "even integer >= 4"),
        (dict(n_groups=2), "even integer >= 4"),
        (dict(n_groups=20, max_combinations=1000), "above max_combinations"),
        (dict(n_groups=10, metric="drawdown"), "unknown metric"),
    ],
)
def test_cscv_guards(kwargs: dict[str, Any], match: str) -> None:
    M = make_trial_matrix(n_obs=600, n_configs=20, seed=0)
    with pytest.raises(ValueError, match=match):
        cscv(M, **kwargs)


def test_cscv_rejects_degenerate_inputs() -> None:
    with pytest.raises(ValueError, match="at least 2 configurations"):
        cscv(np.zeros((100, 1)), n_groups=FAST_S)
    with pytest.raises(ValueError, match="2-D"):
        cscv(np.zeros(100), n_groups=FAST_S)
    with pytest.raises(ValueError, match="NaN or inf"):
        M = make_trial_matrix(n_obs=200, n_configs=5, seed=0)
        M[3, 2] = np.nan
        cscv(M, n_groups=FAST_S)
    with pytest.raises(ValueError, match="at least 2"):
        cscv(make_trial_matrix(n_obs=12, n_configs=5, seed=0), n_groups=10)


def test_zero_variance_column_does_not_crash_or_win() -> None:
    """A config that never trades has an undefined Sharpe; it must score 0, not inf."""
    M = make_trial_matrix(n_obs=600, n_configs=10, seed=0)
    M[:, 3] = 0.0
    res = cscv(M, n_groups=FAST_S)
    assert np.all(np.isfinite(res.logits))
    assert 3 not in set(res.is_best_config.tolist())


# --------------------------------------------------------------------------- #
# Differential test against the independent oracle
# --------------------------------------------------------------------------- #


@requires_purgedcv
@pytest.mark.parametrize("seed", range(4))
def test_pbo_matches_purgedcv(seed: int) -> None:
    """Two independent implementations of Algorithm 2.3 must agree on phi."""
    import purgedcv

    M = make_trial_matrix(n_obs=600, n_configs=20, seed=seed)
    ours = cscv(M, n_groups=FAST_S).pbo
    # purgedcv takes the TRANSPOSE: (n_configs, n_obs), not the paper's (T, N).
    # Neither library can detect a swapped orientation from the data alone; both
    # just return a plausible phi. Ours now refuses the swap outright.
    theirs = purgedcv.probability_of_backtest_overfitting(M.T, n_splits=FAST_S).pbo
    assert ours == pytest.approx(theirs, rel=1e-12), (ours, theirs)


@requires_purgedcv
def test_a_transposed_matrix_is_refused_rather_than_scored() -> None:
    """The orientation hazard, pinned.

    Fed the wrong way round, ``purgedcv`` returns a perfectly plausible number
    instead of complaining. Ours raises, naming the transposition.
    """
    import purgedcv

    M = make_trial_matrix(n_obs=600, n_configs=20, seed=0)
    wrong = purgedcv.probability_of_backtest_overfitting(M, n_splits=FAST_S).pbo
    right = purgedcv.probability_of_backtest_overfitting(M.T, n_splits=FAST_S).pbo
    assert 0.0 <= wrong <= 1.0 and wrong != pytest.approx(right, abs=1e-6)

    with pytest.raises(ValueError, match="more configurations than observations"):
        cscv(M.T, n_groups=FAST_S)
