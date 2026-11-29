import math

import numpy as np
import pytest

from daruma_core.execution.impact import (
    ALMGREN_BETA,
    ALMGREN_ETA,
    HASBROUCK_PERMANENT_MULTIPLE,
    almgren_permanent_bps,
    almgren_temporary_bps,
    crossover_participation,
    fit_impact_exponent,
    impact_bracket,
    kyle_lambda_bps,
    linear_impact_bps,
    obizhaeva_wang_recovery,
    should_slice,
    toth_sqrt_bps,
)


@pytest.mark.parametrize(
    "participation,expected",
    [(0.001, 0.56), (0.005, 1.48), (0.01, 2.24), (0.05, 5.88), (0.10, 8.92)],
)
def test_almgren_reproduces_the_reference_table(participation: float, expected: float) -> None:
    """sigma = 2.5% daily, eta = 0.142, beta = 3/5.

    0.56 / 1.48 / 2.24 / 5.88 / 8.92 bps at 0.1% / 0.5% / 1% / 5% / 10% of daily volume.
    """
    got = almgren_temporary_bps(participation, 2.5).bps
    assert got == pytest.approx(expected, abs=0.01)


@pytest.mark.parametrize(
    "vol,expected_pct",
    [(2.0, 7.49), (2.5, 5.17), (3.0, 3.81), (5.0, 1.63)],
)
def test_crossover_reproduces_the_decisive_number(vol: float, expected_pct: float) -> None:
    """Impact equals the 6 bps one-way taker fee at these participations.

    This is the number that retires the optimal-execution literature at small size.
    """
    got = crossover_participation(6.0, vol) * 100.0
    assert got == pytest.approx(expected_pct, abs=0.02)


def test_crossover_inverts_the_impact_function() -> None:
    for vol in (1.0, 2.5, 5.0, 10.0):
        p = crossover_participation(6.0, vol)
        assert almgren_temporary_bps(p, vol).bps == pytest.approx(6.0, rel=1e-9)


def test_toth_is_the_upper_bracket_at_small_sizes() -> None:
    """1% of daily volume moves price ~0.1 sigma_daily => 25 bps at sigma = 2.5%."""
    hi = toth_sqrt_bps(0.01, 2.5).bps
    assert hi == pytest.approx(25.0, abs=0.01)
    lo = almgren_temporary_bps(0.01, 2.5).bps
    assert hi / lo == pytest.approx(11.2, abs=0.2)


def test_bracket_returns_a_pair_and_orders_it() -> None:
    lo, hi = impact_bracket(0.01, 2.5)
    assert lo.bps < hi.bps
    assert lo.kind == "temporary"
    assert hi.kind == "metaorder"


def test_bracket_stays_ordered_where_the_exponents_cross() -> None:
    """beta = 0.6 > delta = 0.5, so at large participation Almgren overtakes Toth."""
    lo, hi = impact_bracket(0.999, 2.5)
    assert lo.bps <= hi.bps


def test_impact_is_monotone_in_participation() -> None:
    prev = -1.0
    for p in (0.0001, 0.001, 0.01, 0.05, 0.2):
        cur = almgren_temporary_bps(p, 2.5).bps
        assert cur > prev
        prev = cur


def test_participation_above_one_is_refused() -> None:
    with pytest.raises(ValueError, match="exceeds 100%"):
        almgren_temporary_bps(1.5, 2.5)


def test_permanent_impact_requires_an_explicit_liquidity_factor() -> None:
    """(Theta/V) needs shares outstanding. A perp has none, so the caller must decide."""
    with pytest.raises(TypeError):
        almgren_permanent_bps(0.01, 2.5)  # type: ignore[call-arg]  # deliberately omits the required argument
    with pytest.raises(ValueError, match="supplied explicitly"):
        almgren_permanent_bps(0.01, 2.5, liquidity_factor=0.0)
    est = almgren_permanent_bps(0.01, 2.5, liquidity_factor=0.5)
    assert "REJECTED for perps" in est.provenance


def test_equity_vs_perp_liquidity_factor_is_a_4_5x_difference() -> None:
    equity = almgren_permanent_bps(0.01, 2.5, liquidity_factor=200.0).bps
    perp = almgren_permanent_bps(0.01, 2.5, liquidity_factor=0.5).bps
    assert equity / perp == pytest.approx((200.0 / 0.5) ** 0.25, rel=1e-9)
    assert equity / perp == pytest.approx(4.47, abs=0.01)


def test_kyle_lambda_is_labelled_as_not_kyles() -> None:
    est = kyle_lambda_bps(1e-9, 1e6, 100.0)
    assert "NOT Kyle" in est.provenance
    assert est.bps == pytest.approx(1e-9 * 1e6 / 100.0 * 1e4)


def test_linear_form_is_labelled_rejected() -> None:
    assert "REJECTED" in linear_impact_bps(0.01, 100.0).provenance


def test_slicing_loses_at_small_participation_against_measured_timing() -> None:
    """At 1% of ADV the impact saving from 10x slicing is ~1.7 bps, and the p95 timing
    cost on a 1-second BTC tape rises from ~10 bps at 60s to ~31 bps at 600s. The
    saving is an order of magnitude smaller than the risk it buys."""
    for n in (2, 3, 5, 10, 20):
        verdict, msg = should_slice(0.01, 2.5, n, timing_bps_single=9.9)
        assert verdict is False, msg


def test_the_impact_saving_from_slicing_is_small_and_quantified() -> None:
    one = almgren_temporary_bps(0.01, 2.5).bps
    ten = almgren_temporary_bps(0.001, 2.5).bps
    assert one - ten == pytest.approx(1.68, abs=0.02)


def test_slicing_wins_when_timing_is_free() -> None:
    """Not rigged to say no: with zero timing risk, cutting the rate always pays."""
    verdict, msg = should_slice(0.01, 2.5, 10, timing_bps_single=0.0)
    assert verdict is True, msg


def test_slicing_does_not_multiply_a_percentage_fee() -> None:
    """The fee is path-independent (Almgren's epsilon|X|). Only a per-ORDER fee is not."""
    free, _ = should_slice(0.01, 2.5, 4, timing_bps_single=0.0, per_order_fee_bps=0.0)
    charged, _ = should_slice(0.01, 2.5, 4, timing_bps_single=0.0, per_order_fee_bps=5.0)
    assert free is True
    assert charged is False


def test_impact_per_notional_falls_when_the_rate_falls() -> None:
    """Impact is a percentage of notional, so n slices cost almgren(p/n), NOT n x it."""
    p = 0.05
    assert almgren_temporary_bps(p / 4, 2.5).bps < almgren_temporary_bps(p, 2.5).bps
    assert almgren_temporary_bps(p / 4, 2.5).bps == pytest.approx(
        almgren_temporary_bps(p, 2.5).bps * 4**-ALMGREN_BETA, rel=1e-9
    )


def test_should_slice_rejects_n_below_one() -> None:
    with pytest.raises(ValueError):
        should_slice(0.01, 2.5, 0)


def test_obizhaeva_wang_decays_and_is_bounded() -> None:
    assert obizhaeva_wang_recovery(10.0, 0.1, 0.0) == pytest.approx(10.0)
    assert obizhaeva_wang_recovery(10.0, 0.1, 10.0) == pytest.approx(10.0 * math.exp(-1.0))
    assert obizhaeva_wang_recovery(10.0, 1e9, 1.0) == pytest.approx(0.0, abs=1e-12)


def test_fit_recovers_a_known_exponent() -> None:
    rng = np.random.default_rng(7)
    p = np.exp(rng.uniform(np.log(1e-4), np.log(1e-1), 5000))
    y = 3.0 * p**0.6 * np.exp(rng.normal(0, 0.02, p.size))
    fit = fit_impact_exponent(p, y)
    assert fit["beta"] == pytest.approx(0.6, abs=0.01)
    assert fit["c"] == pytest.approx(3.0, rel=0.05)
    assert fit["r2"] > 0.99


def test_fit_refuses_a_handful_of_points() -> None:
    with pytest.raises(ValueError, match="Refusing to fit"):
        fit_impact_exponent(np.array([0.1, 0.2, 0.3]), np.array([1.0, 2.0, 3.0]))


def test_hasbrouck_multiple_is_recorded() -> None:
    """Immediate $0.014, ultimate $0.028: the contemporaneous figure is half the truth."""
    assert pytest.approx(0.028 / 0.014) == HASBROUCK_PERMANENT_MULTIPLE


def test_constants_are_the_published_ones() -> None:
    assert ALMGREN_ETA == 0.142
    assert ALMGREN_BETA == 0.600
