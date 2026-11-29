import math

import pytest

from daruma_core.execution.cost_model import (
    BreakEvenStatus,
    RoundTripCostModel,
    break_even_cost_bps,
    max_holding_days,
    min_barrier_for_precision,
    min_holding_days,
    required_precision,
)
from daruma_core.execution.fees import LiquiditySide


def test_afml_barrier_precisions_in_basis_point_units() -> None:
    """AFML section 15.3: +/-0.5% needs 62% precision, +/-2% needs 53%, at 12 bps."""
    assert required_precision(0.5, 12.0) == pytest.approx(0.62, abs=0.005)
    assert required_precision(2.0, 12.0) == pytest.approx(0.53, abs=0.005)


def test_precision_and_barrier_are_inverses() -> None:
    for b in (0.3, 0.5, 1.0, 2.0, 5.0):
        p = required_precision(b, 12.0)
        assert min_barrier_for_precision(p, 12.0) == pytest.approx(b, rel=1e-9)


def test_a_good_hit_rate_still_needs_a_wide_barrier() -> None:
    """55% precision at 12 bps needs a 1.2% barrier - no intraday strategy reaches it."""
    assert min_barrier_for_precision(0.55, 12.0) == pytest.approx(1.2, abs=1e-9)


def test_precision_at_or_below_half_is_impossible() -> None:
    with pytest.raises(ValueError, match="strictly between"):
        min_barrier_for_precision(0.5, 12.0)


def test_default_liquidity_is_taker_on_both_legs() -> None:
    m = RoundTripCostModel()
    assert m.entry_liquidity is LiquiditySide.TAKER
    assert m.exit_liquidity is LiquiditySide.TAKER
    assert m.components().fee_bps == pytest.approx(12.0)


def test_components_charge_impact_and_spread_on_both_legs() -> None:
    m = RoundTripCostModel(half_spread_bps=1.0, daily_vol_pct=2.5)
    c = m.components(participation=0.01)
    assert c.spread_bps == pytest.approx(2.0)
    assert c.impact_low_bps == pytest.approx(2 * 2.24, abs=0.02)
    assert c.impact_high_bps == pytest.approx(2 * 25.0, abs=0.05)


def test_total_defaults_to_the_pessimistic_bracket() -> None:
    m = RoundTripCostModel(daily_vol_pct=2.5)
    assert m.total_bps(participation=0.01) > m.total_bps(participation=0.01, bound="low")


def test_funding_enters_as_a_holding_cost() -> None:
    m = RoundTripCostModel(funding_pct_per_day=0.0073)
    assert m.components(holding_days=0).funding_bps == 0.0
    assert m.components(holding_days=14).funding_bps == pytest.approx(0.0073 * 100 * 14)


def test_net_edge_gate_is_edge_minus_cost() -> None:
    m = RoundTripCostModel()
    assert m.net_edge_bps(20.0) == pytest.approx(20.0 - 12.0)
    assert m.net_edge_bps(5.0) < 0


def test_break_even_edge_equals_total_cost() -> None:
    m = RoundTripCostModel(half_spread_bps=0.5)
    assert m.break_even_edge_bps() == pytest.approx(m.total_bps())


def test_max_round_trips_for_edge() -> None:
    m = RoundTripCostModel()
    assert m.max_round_trips_for_edge(120.0) == pytest.approx(10.0)


def test_break_even_cost_finds_the_right_level() -> None:
    """A strategy earning 20 bps per round trip breaks even at a 20 bps cost."""
    r = break_even_cost_bps([0.0020] * 100, [1.0] * 100)
    assert r.status == BreakEvenStatus.AVAILABLE
    assert r.break_even_bps == pytest.approx(20.0, abs=0.2)


def test_break_even_typed_status_no_turnover() -> None:
    r = break_even_cost_bps([0.001] * 10, [0.0] * 10)
    assert r.status == BreakEvenStatus.NO_TURNOVER
    assert r.break_even_bps is None


def test_break_even_typed_status_gross_non_positive() -> None:
    """A null here is indistinguishable from zero; a typed reason is strictly better."""
    r = break_even_cost_bps([-0.001] * 10, [1.0] * 10)
    assert r.status == BreakEvenStatus.GROSS_NON_POSITIVE
    assert "ZERO cost" in r.detail


def test_break_even_typed_status_above_search_bound() -> None:
    r = break_even_cost_bps([0.5] * 10, [0.001] * 10, max_bps=50.0)
    assert r.status == BreakEvenStatus.ABOVE_SEARCH_BOUND


def test_break_even_uses_compounding_not_summation() -> None:
    """A positive arithmetic mean can compound negative; the account does the latter."""
    r = break_even_cost_bps([0.5, -0.4] * 50, [1.0] * 100)
    assert r.status == BreakEvenStatus.GROSS_NON_POSITIVE


def test_break_even_length_mismatch_raises() -> None:
    with pytest.raises(ValueError):
        break_even_cost_bps([0.1, 0.2], [1.0])


def test_min_holding_days_with_adverse_carry() -> None:
    """Edge is a one-off; carry accrues. The number is a DEADLINE, not a floor."""
    d = min_holding_days(edge_bps=50.0, round_trip_bps=12.0, funding_pct_per_day=0.0073)
    assert d == pytest.approx((50.0 - 12.0) / (0.0073 * 100))
    assert max_holding_days(50.0, 12.0, 0.0073) == d


def test_min_holding_days_when_edge_never_clears_the_fee() -> None:
    assert math.isinf(min_holding_days(5.0, 12.0, 0.0073))
    assert math.isinf(min_holding_days(5.0, 12.0, 0.0))


def test_min_holding_days_with_favourable_carry() -> None:
    assert min_holding_days(50.0, 12.0, -0.01) == 0.0


def test_cost_components_string_reports_the_fee_share() -> None:
    m = RoundTripCostModel(half_spread_bps=0.1, daily_vol_pct=2.5)
    c = m.components(participation=0.0001)
    assert c.fee_share_low > 0.9
    assert "fee is" in str(c)
