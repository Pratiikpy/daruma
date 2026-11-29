import math
from dataclasses import replace

import numpy as np
import pytest

from daruma_core.execution.algos import (
    Benchmark,
    ChildOrder,
    almgren_chriss_trajectory,
    implementation_shortfall,
    pov,
    select_algo,
    twap,
    vwap,
)
from daruma_core.execution.fees import HOUSE_SCHEDULE, LiquiditySide
from daruma_core.execution.tca import (
    DeviationVerdict,
    MissedTrade,
    SubmissionSnapshot,
    TcaFill,
    analyse_fills,
    deviation_thresholds_for,
    live_vs_backtest_deviation,
)

# ----------------------------------------------------------------------
# algos
# ----------------------------------------------------------------------


def test_child_orders_are_taker_only() -> None:
    with pytest.raises(ValueError, match="taker-budgeted"):
        ChildOrder(0.0, 1.0, LiquiditySide.MAKER)


def test_child_order_needs_positive_qty() -> None:
    with pytest.raises(ValueError):
        ChildOrder(0.0, 0.0)


def test_twap_refuses_to_slice_against_measured_timing_risk() -> None:
    s = twap(10.0, 600.0, 10, participation=0.01, daily_vol_pct=2.5, timing_bps_single=9.9)
    assert s.algo == "single-taker"
    assert s.n_slices == 1
    assert "refused" in s.rationale


def test_twap_slices_when_timing_risk_is_zero() -> None:
    s = twap(10.0, 600.0, 10, participation=0.01, daily_vol_pct=2.5, timing_bps_single=0.0)
    assert s.n_slices == 10


def test_a_percentage_fee_is_path_independent() -> None:
    """n slices of X/n pay the same total fee as one slice of X. Almgren's epsilon|X|."""
    single = twap(10.0, 600.0, 1, participation=0.001, daily_vol_pct=2.5)
    forced = twap(10.0, 600.0, 10, participation=0.001, daily_vol_pct=2.5, force=True)
    assert forced.est_fee_bps == pytest.approx(HOUSE_SCHEDULE.taker_bps)
    assert single.est_fee_bps == pytest.approx(HOUSE_SCHEDULE.taker_bps)


def test_slicing_reduces_impact_and_raises_timing() -> None:
    single = twap(10.0, 600.0, 1, participation=0.01, daily_vol_pct=2.5, timing_bps_single=9.9)
    forced = twap(10.0, 600.0, 9, participation=0.01, daily_vol_pct=2.5, timing_bps_single=9.9, force=True)
    assert forced.est_impact_bps < single.est_impact_bps
    assert forced.est_timing_bps == pytest.approx(9.9 * 3.0)
    assert forced.est_total_bps > single.est_total_bps


def test_twap_children_sum_to_the_order() -> None:
    s = twap(10.0, 600.0, 4, participation=0.001, daily_vol_pct=2.5, force=True)
    assert s.total_qty == pytest.approx(10.0)
    assert [c.t_offset_s for c in s.children] == [150.0, 300.0, 450.0, 600.0]


def test_vwap_weights_by_the_profile() -> None:
    s = vwap(100.0, 400.0, [1, 1, 2, 4], participation=0.001, daily_vol_pct=2.5, force=True)
    qtys = [c.qty for c in s.children]
    assert qtys == pytest.approx([12.5, 12.5, 25.0, 50.0])
    assert s.benchmark is Benchmark.INTERVAL_VWAP


def test_vwap_refuses_a_zero_profile() -> None:
    with pytest.raises(ValueError, match="market is closed"):
        vwap(100.0, 400.0, [0, 0, 0], participation=0.001, daily_vol_pct=2.5, force=True)


def test_pov_reports_an_unfilled_residual() -> None:
    """POV's horizon is an output; in a volume drought it never completes."""
    s = pov(1000.0, 0.1, [10.0] * 5, 60.0, daily_vol_pct=2.5, force=True)
    assert s.total_qty == pytest.approx(5.0)
    assert "RESIDUAL" in s.rationale


def test_pov_completes_when_there_is_volume() -> None:
    s = pov(4.0, 0.1, [100.0] * 5, 60.0, daily_vol_pct=2.5, force=True)
    assert s.total_qty == pytest.approx(4.0)
    assert "RESIDUAL" not in s.rationale


def test_pov_rejects_a_participation_above_one() -> None:
    with pytest.raises(ValueError):
        pov(1.0, 1.5, [1.0], 60.0, daily_vol_pct=2.5)


def test_almgren_chriss_path_is_front_loaded_and_ends_flat() -> None:
    hold, trades, half_life = almgren_chriss_trajectory(
        100.0, 600.0, 10, sigma_per_sqrt_s=0.001, eta=1e-4, risk_aversion=1.0
    )
    assert hold[0] == pytest.approx(100.0)
    assert hold[-1] == 0.0
    assert np.all(np.diff(hold) <= 1e-9)
    assert trades[0] > trades[-1]  # front-loaded
    assert trades.sum() == pytest.approx(100.0)
    assert half_life > 0


def test_almgren_chriss_half_life_is_independent_of_the_horizon() -> None:
    """tau* = 1/kappa is 'the intrinsic time scale of the trade' and does not depend on T."""
    _, _, h1 = almgren_chriss_trajectory(100.0, 600.0, 600, sigma_per_sqrt_s=0.001, eta=1e-4, risk_aversion=1.0)
    _, _, h2 = almgren_chriss_trajectory(100.0, 1200.0, 1200, sigma_per_sqrt_s=0.001, eta=1e-4, risk_aversion=1.0)
    assert h1 == pytest.approx(h2, rel=1e-6)


def test_almgren_chriss_rejects_a_non_convex_cost_function() -> None:
    with pytest.raises(ValueError, match="not strictly convex"):
        almgren_chriss_trajectory(100.0, 100.0, 1, sigma_per_sqrt_s=0.001, eta=1e-6, gamma=1.0, risk_aversion=1.0)


def test_almgren_chriss_rejects_zero_risk_aversion_with_a_pointer_to_twap() -> None:
    with pytest.raises(ValueError, match="use twap"):
        almgren_chriss_trajectory(100.0, 600.0, 10, sigma_per_sqrt_s=0.001, eta=1e-4, risk_aversion=0.0)


def test_implementation_shortfall_refuses_to_slice_at_small_size() -> None:
    s = implementation_shortfall(10.0, 600.0, 10, participation=0.001, daily_vol_pct=2.5, timing_bps_single=9.9)
    assert s.algo == "single-taker"


def test_implementation_shortfall_reports_the_half_life_when_forced() -> None:
    s = implementation_shortfall(10.0, 600.0, 10, participation=0.001, daily_vol_pct=2.5, force=True, eta=1e-4)
    assert "half-life" in s.rationale
    assert s.benchmark is Benchmark.ARRIVAL


def test_select_algo_answers_one_order_at_small_participation() -> None:
    """0.01% of daily volume is far below the 5.17% crossover."""
    s = select_algo(1.0, 10_000.0, 600.0, daily_vol_pct=2.5)
    assert s.algo == "single-taker"
    assert "crossover" in s.rationale


def test_select_algo_never_returns_a_worse_schedule_than_one_order() -> None:
    single = select_algo(1.0, 10_000.0, 600.0, daily_vol_pct=2.5, timing_bps_single=9.9)
    for adv in (10.0, 50.0, 200.0, 1000.0):
        s = select_algo(1.0, adv, 600.0, daily_vol_pct=2.5, timing_bps_single=9.9)
        ref = select_algo(1.0, adv, 600.0, daily_vol_pct=2.5, timing_bps_single=9.9, max_slices=1)
        assert s.est_total_bps <= ref.est_total_bps + 1e-9
    assert single.n_slices == 1


def test_select_algo_slices_above_the_crossover_when_timing_is_cheap() -> None:
    """Not rigged to say no: above the crossover with negligible timing risk it slices."""
    s = select_algo(50.0, 100.0, 3600.0, daily_vol_pct=30.0, timing_bps_single=0.0, max_slices=10)
    assert s.n_slices > 1


def test_select_algo_declines_to_slice_just_above_the_crossover_when_timing_is_real() -> None:
    """Just above the crossover the impact saving is small and measured timing kills it.

    6.5% of daily volume at sigma = 2.5%: the 5.17% crossover is cleared, but the whole
    impact term is 7.0 bps so nothing can be saved that is worth 9.9 bps of extra p95
    timing risk.
    """
    s = select_algo(6.5, 100.0, 3600.0, daily_vol_pct=2.5, timing_bps_single=9.9, max_slices=10)
    assert s.n_slices == 1
    assert "no slicing up to" in s.rationale


def test_select_algo_does_slice_deep_above_the_crossover() -> None:
    """At 50% of daily volume slicing is right and the selector must say so."""
    s = select_algo(50.0, 100.0, 3600.0, daily_vol_pct=30.0, timing_bps_single=50.0, max_slices=10)
    assert s.n_slices > 1


# ----------------------------------------------------------------------
# TCA
# ----------------------------------------------------------------------


_BASE_FILL = TcaFill(
    symbol="BTCUSDT",
    side="buy",
    fill_price=100.10,
    qty=1.0,
    fill_ts=10.0,
    decision_price=100.00,
    decision_ts=8.0,
    arrival_price=100.05,
    interval_vwap=100.08,
    backtest_reference_price=100.00,
    fee_paid_quote=0.06,
)


def _fill(
    *,
    side: str = _BASE_FILL.side,
    fill_price: float = _BASE_FILL.fill_price,
    decision_price: float | None = _BASE_FILL.decision_price,
    interval_vwap: float | None = _BASE_FILL.interval_vwap,
    backtest_reference_price: float | None = _BASE_FILL.backtest_reference_price,
) -> TcaFill:
    return replace(
        _BASE_FILL,
        side=side,
        fill_price=fill_price,
        decision_price=decision_price,
        interval_vwap=interval_vwap,
        backtest_reference_price=backtest_reference_price,
    )


def test_slippage_signs_by_side() -> None:
    assert _fill().slippage_bps(100.0) == pytest.approx(10.0)
    assert _fill(side="sell").slippage_bps(100.0) == pytest.approx(-10.0)


def test_missing_reference_is_nan_not_zero() -> None:
    assert math.isnan(_fill(decision_price=None).slippage_bps(None))


def test_analyse_reports_every_benchmark_and_names_the_missing_ones() -> None:
    fills = [_fill(interval_vwap=None) for _ in range(20)]
    rep = analyse_fills(fills)
    assert "decision" in rep.by_benchmark
    assert "arrival" in rep.by_benchmark
    assert "interval_vwap" in rep.unreported_benchmarks
    assert "submission_mid" in rep.unreported_benchmarks
    assert rep.total_fee_quote == pytest.approx(20 * 0.06)


def test_submission_snapshot_gives_a_mid_and_a_half_spread() -> None:
    s = SubmissionSnapshot(bid=99.9, ask=100.1, last=100.0, ts=1.0)
    assert s.mid == pytest.approx(100.0)
    assert s.half_spread_bps == pytest.approx(10.0)


def test_missed_trade_opportunity_cost_signs_correctly() -> None:
    """Harris section 21.1's third cost bucket, which most reports never price."""
    m = MissedTrade("BTC", "buy", 100.0, 1.0, 0.0, 60.0, counterfactual_price=101.0)
    assert m.opportunity_cost_bps == pytest.approx(100.0)
    m2 = MissedTrade("BTC", "sell", 100.0, 1.0, 0.0, 60.0, counterfactual_price=101.0)
    assert m2.opportunity_cost_bps == pytest.approx(-100.0)


def test_analyse_includes_missed_trades() -> None:
    rep = analyse_fills([_fill() for _ in range(10)], [MissedTrade("B", "buy", 100.0, 1.0, 0, 1, 101.0)])
    assert rep.n_missed == 1
    assert rep.missed_opportunity_bps_mean == pytest.approx(100.0)


def test_analyse_refuses_an_empty_fill_list() -> None:
    with pytest.raises(ValueError, match="no fills"):
        analyse_fills([])


def test_deviation_thresholds_scale_with_the_bar() -> None:
    assert deviation_thresholds_for(60)["good_avg"] == 5.0
    assert deviation_thresholds_for(3600)["good_avg"] == 15.0
    assert deviation_thresholds_for(14400)["good_avg"] == 30.0
    assert deviation_thresholds_for(86400)["good_avg"] == 60.0
    assert deviation_thresholds_for(0)["good_avg"] == 5.0


def test_deviation_insufficient_is_not_a_pass() -> None:
    r = live_vs_backtest_deviation([_fill() for _ in range(3)], 60.0)
    assert r.verdict is DeviationVerdict.INSUFFICIENT
    assert "not a pass" in r.detail


def test_deviation_good_when_fills_track_the_reference() -> None:
    fills = [_fill(fill_price=100.01) for _ in range(20)]
    r = live_vs_backtest_deviation(fills, 60.0)
    assert r.verdict is DeviationVerdict.GOOD
    assert r.mean_bps == pytest.approx(1.0, abs=0.01)


def test_deviation_bad_catches_the_replay_signature() -> None:
    """The replay signature: fills nowhere near the backtest price."""
    fills = [_fill(fill_price=102.0) for _ in range(20)]
    r = live_vs_backtest_deviation(fills, 60.0)
    assert r.verdict is DeviationVerdict.BAD
    assert "replay signature" in r.detail


def test_deviation_reports_how_many_fills_lacked_a_reference() -> None:
    fills = [_fill() for _ in range(10)] + [_fill(backtest_reference_price=None) for _ in range(10)]
    r = live_vs_backtest_deviation(fills, 60.0)
    assert r.n_matched == 10
