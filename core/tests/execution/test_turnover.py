import pytest

from daruma_core.execution.cost_model import RoundTripCostModel
from daruma_core.execution.turnover import (
    Action,
    NoTradeBand,
    OrderIntent,
    RebalanceScheduler,
    ThrottleConfig,
    TurnoverBudget,
    TurnoverThrottle,
    min_notional_gate,
    net_positions,
)

HOUR = 3600.0


def _throttle() -> TurnoverThrottle:
    return TurnoverThrottle(config=ThrottleConfig())


def test_config_rejects_a_stop_that_would_be_blocked_as_noise() -> None:
    with pytest.raises(ValueError, match="risk exit is"):
        ThrottleConfig(stop_loss_bypass_pct=-1.0, noise_band_low_pct=-2.0)


def test_config_rejects_an_inverted_noise_band() -> None:
    with pytest.raises(ValueError, match="low must be"):
        ThrottleConfig(noise_band_low_pct=3.0, noise_band_high_pct=-2.0)


def test_config_rejects_min_hold_longer_than_noise_hold() -> None:
    with pytest.raises(ValueError, match="must not exceed"):
        ThrottleConfig(min_hold_s=4 * HOUR, noise_close_hold_s=3 * HOUR)


def test_per_cycle_cap_binds() -> None:
    t = _throttle()
    t.begin_cycle()
    for i in range(2):
        d = t.check(OrderIntent(f"S{i}", Action.OPEN_LONG, ts=0.0))
        assert d, str(d)
        t.record_open(f"S{i}", "long", 0.0)
    d = t.check(OrderIntent("S2", Action.OPEN_LONG, ts=0.0))
    assert not d
    assert d.rule == "max_opens_per_cycle"


def test_per_hour_cap_binds_across_cycles() -> None:
    t = _throttle()
    for i in range(3):
        t.begin_cycle()
        assert t.check(OrderIntent(f"S{i}", Action.OPEN_LONG, ts=float(i)))
        t.record_open(f"S{i}", "long", float(i))
    t.begin_cycle()
    d = t.check(OrderIntent("S9", Action.OPEN_LONG, ts=10.0))
    assert not d and d.rule == "max_opens_per_hour"
    assert d.retry_after_s is not None and d.retry_after_s > 0


def test_per_hour_cap_expires() -> None:
    t = _throttle()
    for i in range(3):
        t.begin_cycle()
        t.check(OrderIntent(f"S{i}", Action.OPEN_LONG, ts=0.0))
        t.record_open(f"S{i}", "long", 0.0)
    t.begin_cycle()
    assert t.check(OrderIntent("S9", Action.OPEN_LONG, ts=HOUR + 1))


def test_one_position_per_symbol() -> None:
    t = _throttle()
    t.begin_cycle()
    t.record_open("BTC", "long", 0.0)
    d = t.check(OrderIntent("BTC", Action.OPEN_SHORT, ts=1.0))
    assert not d and d.rule == "one_position_per_symbol"


def test_reentry_cooldown_blocks_and_reports_the_wait() -> None:
    t = _throttle()
    t.record_close("BTC", 0.0)
    t.begin_cycle()
    d = t.check(OrderIntent("BTC", Action.OPEN_LONG, ts=HOUR))
    assert not d and d.rule == "reentry_cooldown"
    assert d.retry_after_s == pytest.approx(3 * HOUR)
    t.begin_cycle()
    assert t.check(OrderIntent("BTC", Action.OPEN_LONG, ts=4 * HOUR + 1))


def test_min_hold_blocks_an_early_flat_close() -> None:
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=600.0, price_pnl_pct=0.5, position_opened_ts=0.0))
    assert not d and d.rule == "min_hold"


def test_stop_loss_always_gets_through_the_min_hold() -> None:
    """The clamp that must never block a stop."""
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=60.0, price_pnl_pct=-5.0, position_opened_ts=0.0))
    assert d and d.rule == "stop_bypass"


def test_strong_take_profit_gets_through_the_min_hold() -> None:
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=60.0, price_pnl_pct=12.0, position_opened_ts=0.0))
    assert d and d.rule == "take_profit_bypass"


def test_noise_band_blocks_a_flat_close_after_the_min_hold() -> None:
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=2 * HOUR, price_pnl_pct=0.4, position_opened_ts=0.0))
    assert not d and d.rule == "noise_band"


def test_noise_band_releases_after_the_longer_hold() -> None:
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=4 * HOUR, price_pnl_pct=0.4, position_opened_ts=0.0))
    assert d


def test_close_outside_the_noise_band_passes_after_min_hold() -> None:
    t = _throttle()
    d = t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=2 * HOUR, price_pnl_pct=-2.5, position_opened_ts=0.0))
    assert d


def test_close_without_a_known_entry_is_never_blocked() -> None:
    t = _throttle()
    assert t.check(OrderIntent("BTC", Action.CLOSE_LONG, ts=1.0, price_pnl_pct=0.0))


def test_net_edge_gate_fires_before_every_other_clamp() -> None:
    t = TurnoverThrottle(cost_model=RoundTripCostModel(), edge_margin_bps=5.0)
    t.begin_cycle()
    d = t.check(OrderIntent("BTC", Action.OPEN_LONG, ts=0.0, expected_edge_bps=10.0))
    assert not d and d.rule == "net_edge"
    d = t.check(OrderIntent("BTC", Action.OPEN_LONG, ts=0.0, expected_edge_bps=40.0))
    assert d


def test_every_decision_is_audited() -> None:
    t = _throttle()
    t.begin_cycle()
    t.check(OrderIntent("A", Action.OPEN_LONG, ts=0.0))
    t.record_open("A", "long", 0.0)
    t.check(OrderIntent("A", Action.OPEN_SHORT, ts=1.0))
    assert len(t.audit_log) == 2
    assert not t.audit_log[1].allowed


# ----------------------------------------------------------------------
# no-trade band
# ----------------------------------------------------------------------


def test_band_widens_as_sqrt_of_cost() -> None:
    a = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=50.0)
    b = NoTradeBand(round_trip_bps=48.0, annual_vol_pct=50.0)
    assert b.half_width / a.half_width == pytest.approx(2.0)


def test_band_narrows_as_volatility_rises() -> None:
    a = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=50.0)
    b = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=100.0)
    assert b.half_width < a.half_width


def test_band_blocks_a_small_rebalance() -> None:
    band = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=50.0)
    ok, msg = band.should_trade(0.20, 0.21)
    assert not ok and "inside" in msg


def test_band_trades_to_the_edge_not_to_the_target() -> None:
    band = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=50.0)
    hw = band.half_width
    new = band.clipped_target(0.0, 0.5)
    assert new == pytest.approx(0.5 - hw)
    assert new < 0.5


def test_band_does_not_move_inside_the_band() -> None:
    band = NoTradeBand(round_trip_bps=12.0, annual_vol_pct=50.0)
    assert band.clipped_target(0.2, 0.2 + band.half_width / 2) == 0.2


def test_band_rejects_zero_volatility() -> None:
    with pytest.raises(ValueError):
        _ = NoTradeBand(12.0, 0.0).half_width


# ----------------------------------------------------------------------
# netting, scheduling, budget
# ----------------------------------------------------------------------


def test_net_positions_collapses_opposing_intents() -> None:
    """Two sub-strategies each sending an order pay two round trips to reach one position."""
    out = net_positions([("BTC", 1.0), ("BTC", -0.4), ("ETH", 2.0), ("SOL", 1.0), ("SOL", -1.0)])
    assert out == {"BTC": pytest.approx(0.6), "ETH": 2.0}
    assert "SOL" not in out


def test_min_notional_gate() -> None:
    ok, _ = min_notional_gate(4.0, 5.0)
    assert not ok
    ok, _ = min_notional_gate(6.0, 5.0)
    assert ok


def test_scheduler_respects_its_interval() -> None:
    s = RebalanceScheduler(interval_s=HOUR, band=NoTradeBand(12.0, 50.0))
    assert s.due(0.0)
    s.run(0.0, {}, {})
    assert not s.due(HOUR / 2)
    assert s.due(HOUR)


def test_scheduler_returns_only_moves_that_clear_the_band() -> None:
    band = NoTradeBand(12.0, 50.0)
    s = RebalanceScheduler(interval_s=HOUR, band=band)
    moves = s.run(0.0, {"BTC": 0.0, "ETH": 0.0}, {"BTC": 0.5, "ETH": band.half_width / 2})
    assert "BTC" in moves and "ETH" not in moves


def test_scheduler_expected_turnover_bound() -> None:
    s = RebalanceScheduler(interval_s=86400.0, band=NoTradeBand(12.0, 50.0))
    assert s.expected_annual_round_trips() == pytest.approx(365.0)


def test_budget_is_spent_not_merely_checked() -> None:
    b = TurnoverBudget(annual_vol_pct=50.0, round_trip_bps=12.0)
    allow = b.allowance
    assert round(allow) == 32  # 0.13 SR minus 0.053 of measured funding
    assert b.check()
    b.spend(allow)
    assert not b.check()
    assert "budget exhausted" in b.check().reason
    b.reset()
    assert b.check()


def test_budget_without_funding_matches_carver_exactly() -> None:
    b = TurnoverBudget(annual_vol_pct=50.0, round_trip_bps=12.0, holding_sr_cost=0.0)
    assert round(b.allowance) == 54
