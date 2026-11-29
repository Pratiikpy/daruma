import math

import pytest

from daruma_core.execution.fees import (
    HOUSE_SCHEDULE,
    HOUSE_TAKER_BPS,
    PERP_LIST_TIER0,
    PERP_LIST_TIER1,
    FeeReport,
    FeeSchedule,
    Fill,
    LiquiditySide,
    cost_multiple_sweep,
    schedule_table,
)


def test_house_round_trip_is_the_anchor_number() -> None:
    """0.12% round-trip taker (6 bps per side) is the default working schedule."""
    assert HOUSE_SCHEDULE.round_trip_bps() == pytest.approx(12.0)
    assert HOUSE_TAKER_BPS == 6.0


def test_list_tier0_is_two_and_five_bps() -> None:
    """The list-price ladder starts at maker 2 bps, taker 5 bps."""
    assert PERP_LIST_TIER0.maker_bps == 2.0
    assert PERP_LIST_TIER0.taker_bps == 5.0
    assert PERP_LIST_TIER0.round_trip_bps() == pytest.approx(10.0)


def test_unknown_liquidity_cannot_resolve_to_maker() -> None:
    """Some engines resolve an unknown liquidity side to MAKER silently. This one refuses to."""
    with pytest.raises(ValueError, match="not allowed"):
        HOUSE_SCHEDULE.rate_bps(LiquiditySide.UNKNOWN, on_unknown="maker")


def test_unknown_liquidity_defaults_to_taker() -> None:
    assert HOUSE_SCHEDULE.rate_bps(LiquiditySide.UNKNOWN) == HOUSE_SCHEDULE.taker_bps


def test_unknown_liquidity_can_be_made_fatal() -> None:
    with pytest.raises(ValueError, match="Refusing to price"):
        HOUSE_SCHEDULE.rate_bps(LiquiditySide.UNKNOWN, on_unknown="raise")


def test_conservative_schedule_is_the_worst_case_max_rule() -> None:
    """The worst-case rule: max(taker, maker) on BOTH sides."""
    s = FeeSchedule.conservative(maker_bps=2.0, taker_bps=5.0)
    assert s.maker_bps == 5.0
    assert s.taker_bps == 5.0
    assert s.round_trip_bps(LiquiditySide.MAKER, LiquiditySide.MAKER) == pytest.approx(10.0)


def test_negative_taker_is_rejected() -> None:
    """No venue pays to cross the spread; a negative taker is a units bug."""
    with pytest.raises(ValueError, match="negative"):
        FeeSchedule(maker_bps=0.0, taker_bps=-0.5)


def test_negative_maker_rebate_is_allowed_but_is_not_the_default() -> None:
    """Some backtester examples ship maker = -0.00005. Representable, not applicable."""
    s = FeeSchedule(maker_bps=-0.5, taker_bps=7.0, name="market-maker-programme")
    assert s.rate_bps(LiquiditySide.MAKER) == -0.5
    assert s.round_trip_bps(LiquiditySide.MAKER, LiquiditySide.MAKER) == pytest.approx(-1.0)


def test_from_account_handles_the_negative_fee_convention() -> None:
    """Some venues report a charge as a negative decimal fraction."""
    s = FeeSchedule.from_account(maker_rate=-0.0002, taker_rate=-0.0005)
    assert s.maker_bps == pytest.approx(2.0)
    assert s.taker_bps == pytest.approx(5.0)


def test_reported_fee_beats_the_estimate() -> None:
    """Two paths exist: the static estimate and the venue's realised number."""
    f = Fill("BTCUSDT", "buy", 100.0, 1.0, LiquiditySide.TAKER, fee_paid_quote=0.03)
    assert HOUSE_SCHEDULE.fee_quote(f) == pytest.approx(0.03)
    assert HOUSE_SCHEDULE.fee_quote(f, prefer_reported=False) == pytest.approx(100.0 * 6.0 / 1e4)


def test_cost_multiple_scales_both_legs() -> None:
    s = HOUSE_SCHEDULE.scaled(2.0)
    assert s.round_trip_bps() == pytest.approx(24.0)
    assert HOUSE_SCHEDULE.scaled(0.0).round_trip_bps() == 0.0


def test_cost_multiple_sweep_reports_all_three() -> None:
    """0x / 1x / 2x in the same artefact."""
    r = cost_multiple_sweep(gross_bps=100.0, round_trips=5.0, schedule=HOUSE_SCHEDULE)
    assert r.zero == 100.0
    assert r.real == pytest.approx(100.0 - 5 * 12.0)
    assert r.double == pytest.approx(100.0 - 10 * 12.0)
    assert r.survives_double is False
    assert r.cost_sensitivity == pytest.approx(0.60)


def test_sweep_survives_double_when_edge_is_large() -> None:
    r = cost_multiple_sweep(gross_bps=500.0, round_trips=5.0, schedule=HOUSE_SCHEDULE)
    assert r.survives_double is True


def test_fill_signed_qty() -> None:
    assert Fill("X", "buy", 1.0, 3.0, LiquiditySide.TAKER).signed_qty == 3.0
    assert Fill("X", "sell", 1.0, 3.0, LiquiditySide.TAKER).signed_qty == -3.0


def test_schedule_table_is_comparable() -> None:
    t = schedule_table([PERP_LIST_TIER0, PERP_LIST_TIER1, HOUSE_SCHEDULE])
    assert t["perp-list-tier0"] == pytest.approx(10.0)
    assert t["perp-list-tier1"] == pytest.approx(9.0)
    assert t["house-working"] == pytest.approx(12.0)


def test_zero_gross_gives_infinite_sensitivity_not_a_crash() -> None:
    r = FeeReport(zero=0.0, real=-12.0, double=-24.0)
    assert math.isinf(r.cost_sensitivity)
