"""Tests for :mod:`validation.deflated_sharpe`.

Every reference number here comes from the published papers (Bailey & López de
Prado 2012 and 2014; Bailey, Borwein, López de Prado & Zhu 2014) or from an
independent implementation. Where this module's arithmetic disagrees with the
authors' own worked example, this module is wrong.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pytest

from daruma_core.validation.deflated_sharpe import (
    DSR_ACCEPT,
    EULER_MASCHERONI,
    SharpeMoments,
    _psr_from_moments,
    deflated_sharpe_ratio,
    deflation_curve,
    effective_n_trials,
    expected_max_sharpe,
    expected_max_z,
    minimum_backtest_length,
    minimum_track_record_length,
    probabilistic_sharpe_ratio,
    required_sharpe_annual,
    sharpe_moments,
)

from .conftest import (
    BARS_PER_YEAR,
    EXAMPLE_OBSERVED_SR,
    EXPECTED_MAX_Z_200,
    MIN_BTL_200_AT_EXAMPLE_SR,
    best_of_n_noise_strategies,
    requires_purgedcv,
    returns_with_annual_sharpe,
)

# The paper's worked example: Bailey & Lopez de Prado 2014, section "A Practical
# Application". N=100, V[SR]=1/2 annual, T=1250, skew=-3, kurtosis=10, SR=2.5
# annualised on 5 years of daily data at 250 observations per year.
PAPER_N = 100
PAPER_VAR = 0.5
PAPER_T = 1250
PAPER_SKEW = -3.0
PAPER_KURT = 10.0
PAPER_SR_ANNUAL = 2.5
PAPER_Q = 250


# --------------------------------------------------------------------------- #
# Expected maximum from noise
# --------------------------------------------------------------------------- #


def test_euler_mascheroni_is_right() -> None:
    """The constant is pinned to full double precision."""
    assert pytest.approx(0.57721566490153286, abs=1e-15) == EULER_MASCHERONI


@pytest.mark.parametrize(
    "n,expected,source",
    [
        (10, 1.574598, "AMS 2014 (Pseudo-Mathematics): N=10 gives expected IS Sharpe 1.57 at true SR 0"),
        (128, 2.616269, "AMS: '7 binomial parameters -> N=2^7=128, expected max above 2.6'"),
        (200, EXPECTED_MAX_Z_200, "the worked example's +2.766, and purgedcv._expected_max_z(200)"),
    ],
)
def test_expected_max_z_reproduces_published_values(n: int, expected: float, source: str) -> None:
    assert expected_max_z(n) == pytest.approx(expected, abs=1e-5), source


def test_expected_max_z_is_zero_at_one_trial() -> None:
    """No selection means no deflation, which makes DSR reduce exactly to PSR(0)."""
    assert expected_max_z(1) == 0.0


def test_expected_max_z_respects_its_own_upper_bound() -> None:
    """``E[max_N] < sqrt(2 ln N)`` — the upper bound quoted with the approximation."""
    for n in (2, 10, 50, 200, 1000, 10_000):
        assert expected_max_z(n) < math.sqrt(2.0 * math.log(n))


def test_expected_max_z_is_monotone_increasing() -> None:
    grid = [1, 2, 5, 10, 50, 200, 1000, 5000]
    vals = [expected_max_z(n) for n in grid]
    assert vals == sorted(vals)


def test_expected_max_z_rejects_zero_trials() -> None:
    with pytest.raises(ValueError, match="n_trials must be >= 1"):
        expected_max_z(0)


def test_expected_max_sharpe_is_the_scaled_version() -> None:
    """Scaling to Sharpe ratios: ``E[max SR] = E[SR] + sqrt(V[SR]) * E[max_N]``."""
    got = expected_max_sharpe(200, var_trial_sharpe_annual=0.25, bars_per_year=365, mean_trial_sharpe_annual=0.1)
    assert got == pytest.approx(0.1 + 0.5 * EXPECTED_MAX_Z_200, rel=1e-12)


# --------------------------------------------------------------------------- #
# The paper's worked example — the settled units convention
# --------------------------------------------------------------------------- #


def _paper_moments() -> SharpeMoments:
    return SharpeMoments(
        sr_per_bar=PAPER_SR_ANNUAL / math.sqrt(PAPER_Q),
        skew=PAPER_SKEW,
        kurtosis_non_excess=PAPER_KURT,
        n_obs=PAPER_T,
    )


def test_paper_worked_example_threshold_and_dsr() -> None:
    """Reproduces ``SR* = 0.1132`` and ``DSR = 0.9004``."""
    sr_star_annual = expected_max_sharpe(PAPER_N, var_trial_sharpe_annual=PAPER_VAR, bars_per_year=PAPER_Q)
    sr_star_per_bar = sr_star_annual / math.sqrt(PAPER_Q)
    assert sr_star_per_bar == pytest.approx(0.1132, abs=5e-5)
    assert _psr_from_moments(_paper_moments(), sr_star_per_bar) == pytest.approx(0.9004, abs=5e-5)


@pytest.mark.parametrize(
    "skew,kurt,expected_n",
    [
        (PAPER_SKEW, PAPER_KURT, 46),  # "DSR = 0.9505 at N = 46"
        (0.0, 3.0, 88),  # "had the strategy exhibited Normal returns... N = 88"
    ],
)
def test_paper_worked_example_trial_count_at_which_it_stops_passing(skew: float, kurt: float, expected_n: int) -> None:
    """The paper's second and third numbers, and they pin the kurtosis convention.

    Non-excess kurtosis is what makes 46 and 88 come out; excess kurtosis gives a
    different pair. This is the test that would catch a mistyped denominator such as
    ``(kurt-1)/.4``.
    """
    m = SharpeMoments(
        sr_per_bar=PAPER_SR_ANNUAL / math.sqrt(PAPER_Q),
        skew=skew,
        kurtosis_non_excess=kurt,
        n_obs=PAPER_T,
    )

    def dsr_at(n: int) -> float:
        sr_star = expected_max_sharpe(n, var_trial_sharpe_annual=PAPER_VAR, bars_per_year=PAPER_Q) / math.sqrt(PAPER_Q)
        return _psr_from_moments(m, sr_star)

    # The paper states DSR = 0.9505 at this N, to four decimal places.
    assert dsr_at(expected_n) == pytest.approx(0.9505, abs=5e-5)
    # And it must be the last N that rounds there: the DSR falls as the search widens.
    assert round(dsr_at(expected_n + 1), 4) < 0.9505
    assert dsr_at(expected_n - 1) > dsr_at(expected_n) > dsr_at(expected_n + 1)


def test_dsr_falls_as_the_search_widens() -> None:
    r = returns_with_annual_sharpe(1.5, seed=1)
    prev = 1.1
    for n in (1, 5, 20, 100, 200, 1000):
        res = deflated_sharpe_ratio(r, n_trials=n, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
        assert res.dsr is not None
        assert res.dsr < prev
        prev = res.dsr


def test_dsr_at_one_trial_equals_psr_zero() -> None:
    r = returns_with_annual_sharpe(0.8, seed=2)
    res = deflated_sharpe_ratio(r, n_trials=1, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert res.dsr == pytest.approx(res.psr_zero, rel=1e-12)
    assert res.dsr == pytest.approx(probabilistic_sharpe_ratio(r, bars_per_year=BARS_PER_YEAR), rel=1e-12)


# --------------------------------------------------------------------------- #
# The worked example
# --------------------------------------------------------------------------- #


def test_worked_example_dsr_is_0_0110() -> None:
    """T=1440, q=365, V=0.25 annual, Gaussian, SR=0.229 -> DSR = 0.0110 at N=200.

    This is the number that says the best observed result is noise once the search is
    priced in.
    """
    m = SharpeMoments(
        sr_per_bar=EXAMPLE_OBSERVED_SR / math.sqrt(BARS_PER_YEAR),
        skew=0.0,
        kurtosis_non_excess=3.0,
        n_obs=1440,
    )
    sr_star = expected_max_sharpe(200, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR) / math.sqrt(
        BARS_PER_YEAR
    )
    assert _psr_from_moments(m, sr_star) == pytest.approx(0.0110, abs=5e-4)


@pytest.mark.parametrize(
    "n_trials,expected",
    [(1, 0.829), (5, 1.426), (20, 1.781), (200, 2.214)],
)
def test_required_sharpe_reproduces_the_canon_table(n_trials: int, expected: float) -> None:
    """The annualised Sharpe needed for DSR >= 0.95 over 1440 daily bars.

    **Even at N = 1** — one idea, no search, no sweep — 1440 daily bars demand 0.829
    against the observed 0.229. That is 3.6x short before a single alternative is
    considered.
    """
    got = required_sharpe_annual(
        n_obs=1440,
        n_trials=n_trials,
        var_trial_sharpe_annual=0.25,
        bars_per_year=BARS_PER_YEAR,
    )
    assert got == pytest.approx(expected, abs=0.005)


def test_required_sharpe_is_the_exact_inverse_of_the_dsr() -> None:
    for n_trials in (1, 10, 200):
        req = required_sharpe_annual(
            n_obs=1440,
            n_trials=n_trials,
            var_trial_sharpe_annual=0.25,
            bars_per_year=BARS_PER_YEAR,
        )
        m = SharpeMoments(
            sr_per_bar=req / math.sqrt(BARS_PER_YEAR),
            skew=0.0,
            kurtosis_non_excess=3.0,
            n_obs=1440,
        )
        sr_star = expected_max_sharpe(n_trials, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR) / math.sqrt(
            BARS_PER_YEAR
        )
        assert _psr_from_moments(m, sr_star) == pytest.approx(DSR_ACCEPT, abs=1e-9)


# --------------------------------------------------------------------------- #
# Minimum Backtest Length
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "n,sr,expected,quote",
    [
        (200, EXAMPLE_OBSERVED_SR, MIN_BTL_200_AT_EXAMPLE_SR, "worked example: 145.8 years vs 3.9 held"),
        (45, 1.0, 4.998, "'if only 5 years of data are available, no more than 45 configurations'"),
        (7, 1.0, 1.923, "'after only 7 independent configurations... a 2-year backtest'"),
    ],
)
def test_minimum_backtest_length_reproduces_the_paper(n: int, sr: float, expected: float, quote: str) -> None:
    assert minimum_backtest_length(n, target_sharpe_annual=sr) == pytest.approx(expected, rel=1e-3), quote


def test_minimum_backtest_length_is_the_wall() -> None:
    """3.9 years held. Nothing in the deflation table opens a door."""
    held = 1440 / BARS_PER_YEAR
    assert held == pytest.approx(3.945, abs=0.001)
    assert minimum_backtest_length(200, target_sharpe_annual=EXAMPLE_OBSERVED_SR) / held > 36


def test_minimum_backtest_length_guards() -> None:
    with pytest.raises(ValueError):
        minimum_backtest_length(200, target_sharpe_annual=0.0)
    with pytest.raises(ValueError):
        minimum_backtest_length(0, target_sharpe_annual=1.0)


@pytest.mark.parametrize(
    "m,rho,expected",
    [(200, 0.0, 200.0), (200, 0.95, 10.95), (50, 0.95, 3.45), (1000, 0.0, 1000.0)],
)
def test_effective_n_trials_matches_appendix_a3(m: int, rho: float, expected: float) -> None:
    assert effective_n_trials(m, mean_correlation=rho) == pytest.approx(expected, rel=1e-12)


def test_the_correlated_trials_escape_hatch_does_not_open() -> None:
    """Even 200 trials that are 95% correlated need 50 years; 3.9 are held.

    Reproduced here so the claim is a test, not a recollection.
    """
    n_eff = effective_n_trials(200, mean_correlation=0.95)
    years = minimum_backtest_length(round(n_eff), target_sharpe_annual=EXAMPLE_OBSERVED_SR)
    assert years > 40.0
    assert years / (1440 / BARS_PER_YEAR) > 10


def test_effective_n_trials_rejects_an_out_of_range_correlation() -> None:
    with pytest.raises(ValueError, match="mean_correlation must be in"):
        effective_n_trials(200, mean_correlation=1.5)
    with pytest.raises(ValueError, match="mean_correlation must be in"):
        effective_n_trials(200, mean_correlation=-0.9)


# --------------------------------------------------------------------------- #
# Minimum Track Record Length — the unit trap
# --------------------------------------------------------------------------- #


def test_min_track_record_length_cannot_be_fed_the_wrong_unit() -> None:
    """``purgedcv.min_track_record_length`` takes a scalar Sharpe and, fed an
    annualised one where a per-bar one belongs, understates the required sample with
    no error. Ours takes returns, so there is no such call site."""
    import inspect

    sig = inspect.signature(minimum_track_record_length)
    assert set(sig.parameters) >= {"returns", "bars_per_year"}
    assert all(p.kind is inspect.Parameter.KEYWORD_ONLY for p in sig.parameters.values()), (
        "every parameter must be keyword-only so units cannot be passed positionally"
    )
    with pytest.raises(TypeError):
        minimum_track_record_length(np.zeros(10) + 0.01)  # type: ignore[call-arg]


def test_min_track_record_length_is_infinite_when_the_sharpe_is_below_benchmark() -> None:
    r = returns_with_annual_sharpe(0.2, seed=4)
    got = minimum_track_record_length(returns=r, bars_per_year=BARS_PER_YEAR, benchmark_sharpe_annual=2.0)
    assert math.isinf(got)


def test_min_track_record_length_shrinks_as_the_sharpe_grows() -> None:
    a = minimum_track_record_length(returns=returns_with_annual_sharpe(0.5, seed=5), bars_per_year=BARS_PER_YEAR)
    b = minimum_track_record_length(returns=returns_with_annual_sharpe(2.0, seed=5), bars_per_year=BARS_PER_YEAR)
    assert b < a


# --------------------------------------------------------------------------- #
# Units and API guards
# --------------------------------------------------------------------------- #


def test_bars_per_year_is_mandatory_and_keyword_only_everywhere() -> None:
    """The structural fix for trap 1. There is no positional path into a unit error."""
    import inspect

    from daruma_core.validation import deflated_sharpe as ds

    for name in (
        "probabilistic_sharpe_ratio",
        "deflated_sharpe_ratio",
        "expected_max_sharpe",
        "required_sharpe_annual",
        "minimum_track_record_length",
    ):
        sig = inspect.signature(getattr(ds, name))
        p = sig.parameters["bars_per_year"]
        assert p.kind is inspect.Parameter.KEYWORD_ONLY, name
        assert p.default is inspect.Parameter.empty, f"{name}: bars_per_year must have no default"

    r = returns_with_annual_sharpe(1.0, seed=6)
    with pytest.raises(TypeError):
        deflated_sharpe_ratio(r, n_trials=10, var_trial_sharpe_annual=0.25)  # type: ignore[call-arg]


def test_no_public_function_accepts_a_bare_sharpe() -> None:
    """Scalar Sharpes only appear behind an explicitly unit-named parameter."""
    import inspect

    from daruma_core.validation import deflated_sharpe as ds

    for name in ds.__all__:
        obj = getattr(ds, name)
        if not callable(obj) or inspect.isclass(obj):
            continue
        for pname in inspect.signature(obj).parameters:
            if "sharpe" in pname:
                assert pname.endswith(("_annual", "_sharpe_annual")) or pname in {
                    "n_trials_grid",
                    "sharpe_annual",
                }, f"{name}({pname}) does not name its unit"


def test_kurtosis_is_non_excess() -> None:
    """Gaussian returns must report kurtosis 3.0, not 0.0."""
    rng = np.random.default_rng(0)
    m = sharpe_moments(rng.standard_normal(200_000))
    assert m.kurtosis_non_excess == pytest.approx(3.0, abs=0.05)
    assert abs(m.skew) < 0.05


def test_psr_denominator_matches_the_published_form() -> None:
    m = SharpeMoments(sr_per_bar=0.2, skew=-1.5, kurtosis_non_excess=9.0, n_obs=500)
    assert m.psr_denominator == pytest.approx(1.0 - (-1.5) * 0.2 + ((9.0 - 1.0) / 4.0) * 0.04)


# --------------------------------------------------------------------------- #
# Refusal states
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "returns,reason",
    [
        (np.array([0.01]), "insufficient-observations"),
        (np.full(100, 0.01), "zero-dispersion-returns"),
        (np.array([0.01, np.nan, 0.02]), "non-finite-returns"),
    ],
)
def test_unsupported_states_are_typed_not_plausible_floats(returns: np.ndarray, reason: str) -> None:
    """A first-class refusal beats ``"dsr": null`` and beats a plausible number.

    A bare null does not say why, and a float that looks fine is worse than both.
    """
    res = deflated_sharpe_ratio(returns, n_trials=10, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert res.status == "unsupported"
    assert res.reason == reason
    assert res.dsr is None and res.passes is None
    assert "UNSUPPORTED" in res.report()


@pytest.mark.parametrize("bad", [dict(n_trials=0), dict(var_trial_sharpe_annual=-1.0)])
def test_invalid_arguments_raise(bad: dict[str, float]) -> None:
    kwargs: dict[str, Any] = dict(n_trials=10, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    kwargs.update(bad)
    with pytest.raises(ValueError):
        deflated_sharpe_ratio(returns_with_annual_sharpe(1.0, seed=7), **kwargs)


def test_zero_bars_per_year_raises() -> None:
    with pytest.raises(ValueError, match="bars_per_year"):
        deflated_sharpe_ratio(
            returns_with_annual_sharpe(1.0, seed=8),
            n_trials=10,
            var_trial_sharpe_annual=0.25,
            bars_per_year=0,
        )


# --------------------------------------------------------------------------- #
# KILL / ACCEPT
# --------------------------------------------------------------------------- #


def test_dsr_kills_the_best_of_200_pure_noise_strategies() -> None:
    """The whole point of the statistic, on data whose true Sharpe is zero.

    The naive PSR — "probability the true Sharpe exceeds zero" — accepts the winner,
    because it does not know a search happened. The DSR rejects it.
    """
    winner, all_sr, _ = best_of_n_noise_strategies(n_trials=200, n_obs=1440, seed=11)
    var_annual = float(np.var(all_sr, ddof=1))

    res = deflated_sharpe_ratio(
        winner,
        n_trials=200,
        var_trial_sharpe_annual=var_annual,
        bars_per_year=BARS_PER_YEAR,
    )
    assert res.status == "ok"
    assert res.sr_annual is not None and res.psr_zero is not None and res.dsr is not None
    assert res.sr_annual > 0.5, "the max of 200 noise draws should look good"
    assert res.psr_zero > 0.95, "the undeflated statistic accepts it — that is the failure mode"
    assert res.dsr < 0.5, f"DSR failed to reject a known-noise winner: {res.dsr}"
    assert res.passes is False


@pytest.mark.parametrize("seed", range(8))
def test_dsr_kills_noise_winners_across_seeds(seed: int) -> None:
    """One lucky seed proves nothing. This must hold every time."""
    winner, all_sr, _ = best_of_n_noise_strategies(n_trials=200, n_obs=1440, seed=seed)
    res = deflated_sharpe_ratio(
        winner,
        n_trials=200,
        var_trial_sharpe_annual=float(np.var(all_sr, ddof=1)),
        bars_per_year=BARS_PER_YEAR,
    )
    assert res.passes is False, (seed, res.dsr, res.sr_annual)


def test_dsr_accepts_a_genuinely_strong_strategy() -> None:
    """No power means no use. A real edge, searched just as hard, must pass."""
    r = returns_with_annual_sharpe(3.0, n=1440, seed=12)
    res = deflated_sharpe_ratio(r, n_trials=200, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert res.status == "ok"
    assert res.dsr is not None and res.min_backtest_years is not None
    assert res.dsr > DSR_ACCEPT
    assert res.passes is True
    assert res.min_backtest_years < res.years_held, (
        "a strategy that passes must also clear its own minimum backtest length"
    )


def test_min_track_record_gate_is_algebraically_the_dsr_itself() -> None:
    """An honest finding, recorded as a test rather than as a claim.

    A common gate is ``dsr >= 0.95 AND observations >= minimum_observations``.
    Deriving it shows the two halves are **the same inequality** when MinTRL is taken against the deflated benchmark
    at the same confidence: both reduce to
    ``(n-1) >= (z*sqrt(denom)/(SR - SR*))^2``.

    So that conjunction is not a second opinion. It is worth keeping for rounding
    robustness and worth reporting separately — but the independent gate is
    Minimum Backtest Length, tested below.
    """
    for sr_annual, n_obs, n_trials in [(3.0, 1440, 200), (0.5, 1440, 20), (8.0, 40, 5)]:
        res = deflated_sharpe_ratio(
            returns_with_annual_sharpe(sr_annual, n=n_obs, seed=13),
            n_trials=n_trials,
            var_trial_sharpe_annual=0.25,
            bars_per_year=BARS_PER_YEAR,
        )
        assert res.dsr is not None
        assert (res.dsr >= DSR_ACCEPT) == res.record_sufficient, (sr_annual, n_obs, n_trials)


def test_a_strategy_can_clear_the_dsr_and_still_fail_on_backtest_length() -> None:
    """The gate that is genuinely independent, and the one that binds in practice.

    Highly correlated trials (V[SR] small) make the DSR threshold easy while
    Minimum Backtest Length stays hard, because MinBTL does not care how correlated
    the trials were — it asks whether a sample this long can support a search this
    wide at the observed Sharpe at all.

    Annual SR 1.25 over 1440 bars with 200 trials at V=0.01: DSR passes, MinBTL
    demands 4.9 years against 3.94 held, so the verdict is **fail**. This is a
    miniature of the worked example, where MinBTL asks for 145.8 years.
    """
    r = returns_with_annual_sharpe(1.25, n=1440, seed=17)
    res = deflated_sharpe_ratio(r, n_trials=200, var_trial_sharpe_annual=0.01, bars_per_year=BARS_PER_YEAR)
    assert res.dsr is not None and res.min_backtest_years is not None
    assert res.dsr > DSR_ACCEPT, res.dsr
    assert res.record_sufficient is True
    assert res.min_backtest_years > res.years_held
    assert res.backtest_long_enough is False
    assert res.passes is False, "MinBTL must be able to veto a passing DSR"
    assert "sufficient: False" in res.report()


def test_report_flags_a_declared_trial_count() -> None:
    r = returns_with_annual_sharpe(1.0, seed=14)
    res = deflated_sharpe_ratio(r, n_trials=10, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert "DECLARED, NOT COUNTED" in res.report()


# --------------------------------------------------------------------------- #
# Deflation curve
# --------------------------------------------------------------------------- #


def test_deflation_curve_shows_the_correction_growing_with_the_trial_count() -> None:
    rows = deflation_curve(
        [1, 5, 20, 50, 200, 1000],
        n_obs=1440,
        var_trial_sharpe_annual=0.25,
        bars_per_year=BARS_PER_YEAR,
        observed_sharpe_annual=EXAMPLE_OBSERVED_SR,
    )
    assert [r["sr_star_annual"] for r in rows] == sorted(r["sr_star_annual"] for r in rows)
    assert [r["required_sharpe_annual"] for r in rows] == sorted(r["required_sharpe_annual"] for r in rows)
    dsrs = [r["dsr_at_observed"] for r in rows]
    assert dsrs == sorted(dsrs, reverse=True)
    assert rows[0]["sr_star_annual"] == 0.0
    assert rows[0]["required_sharpe_annual"] == pytest.approx(0.829, abs=0.005)
    assert rows[-2]["required_sharpe_annual"] == pytest.approx(2.214, abs=0.005)
    # And the honesty line: even one trial demands 3.6x what we have observed.
    assert rows[0]["required_sharpe_annual"] / EXAMPLE_OBSERVED_SR > 3.5


# --------------------------------------------------------------------------- #
# Differential tests against the independent oracle
# --------------------------------------------------------------------------- #


@requires_purgedcv
def test_expected_max_z_matches_purgedcv() -> None:
    from purgedcv._metrics import _expected_max_z

    for n in (2, 10, 46, 88, 100, 128, 200, 1000, 10_000):
        assert expected_max_z(n) == pytest.approx(_expected_max_z(n), rel=1e-12)


@requires_purgedcv
def test_minimum_backtest_length_matches_purgedcv() -> None:
    import purgedcv

    for n, sr in [(200, 0.229), (45, 1.0), (7, 1.0), (1000, 0.5)]:
        assert minimum_backtest_length(n, target_sharpe_annual=sr) == pytest.approx(
            purgedcv.minimum_backtest_length(n, target_sharpe=sr), rel=1e-12
        )


@requires_purgedcv
@pytest.mark.parametrize("seed", range(5))
def test_dsr_matches_purgedcv(seed: int) -> None:
    import purgedcv

    r = returns_with_annual_sharpe(1.2, n=1440, seed=seed)
    ours = deflated_sharpe_ratio(r, n_trials=200, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    theirs = purgedcv.deflated_sharpe_ratio_full(r, n_trials=200, var_sharpe=0.25, bars_per_year=BARS_PER_YEAR)
    assert ours.dsr == pytest.approx(theirs.dsr, rel=1e-10)
    assert ours.sr_per_bar == pytest.approx(theirs.observed_sr, rel=1e-12)
    assert ours.sr_star_per_bar == pytest.approx(theirs.sr_star, rel=1e-12)
    assert ours.expected_max_z == pytest.approx(theirs.expected_max_z, rel=1e-12)
    assert ours.skew == pytest.approx(theirs.skew, rel=1e-12)
    assert ours.kurtosis_non_excess == pytest.approx(theirs.kurt, rel=1e-12)


@requires_purgedcv
def test_the_annualisation_trap_is_reproducible_in_the_reference_and_absent_here() -> None:
    """Pin the unit trap in the reference implementation, so the claim stays true.

    ``purgedcv.deflated_sharpe_ratio_full`` without ``bars_per_year`` treats
    ``var_sharpe`` as per-observation. Feeding it an annual variance produces a
    threshold far too low and a DSR that accepts anything. Ours cannot be called
    without the unit.
    """
    import purgedcv

    r = returns_with_annual_sharpe(EXAMPLE_OBSERVED_SR, n=1440, seed=0)
    wrong = purgedcv.deflated_sharpe_ratio_full(r, n_trials=200, var_sharpe=0.25)
    right = purgedcv.deflated_sharpe_ratio_full(r, n_trials=200, var_sharpe=0.25, bars_per_year=BARS_PER_YEAR)
    assert wrong.dsr != pytest.approx(right.dsr, abs=1e-6)
    assert right.dsr < 0.05
    ours = deflated_sharpe_ratio(r, n_trials=200, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert ours.dsr == pytest.approx(right.dsr, rel=1e-10)


def test_required_sharpe_brackets_when_trial_sharpes_spread_widely() -> None:
    """A fixed +1 search step failed once sr_star sat far above 60; doubling finds the root and it clears the bar."""
    sr = required_sharpe_annual(n_obs=120, n_trials=12, var_trial_sharpe_annual=1.0e8, bars_per_year=8760)
    assert math.isfinite(sr) and sr > math.sqrt(1.0e8)
