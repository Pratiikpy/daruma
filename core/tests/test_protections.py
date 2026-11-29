"""PRD P6: protections with a reason and an end, lifting by themselves. The scenarios are freqtrade's own
(``tests/plugins/test_protections.py``: same windows, limits, ages and reason texts), run on Daruma's closed trades."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from daruma_core.kernel.types import Protection
from daruma_core.protect.protections import (
    LowProfitPairs,
    MaxDrawdown,
    ProtectionConfigError,
    StoplossGuard,
    active,
    build,
    ladder_lock,
    max_drawdown,
)
from daruma_core.protect.trades import ClosedTrade

NOW = int(datetime(2026, 11, 29, 12, 0, tzinfo=UTC).timestamp())
XRP, BCH, ETH, LTC = "0x" + "1" * 40, "0x" + "2" * 40, "0x" + "3" * 40, "0x" + "4" * 40


def trade(asset: str, min_ago_close: int, *, reason: str = "stop_loss", rate: float = 0.9) -> ClosedTrade:
    """A close ``min_ago_close`` minutes ago that turned 100 of cost into ``100 * rate``."""
    return ClosedTrade(asset, NOW - min_ago_close * 60, 1, "0x", 10, 100_000_000, int(100_000_000 * rate), reason)


def test_stoploss_guard_counts_recent_stops_only_and_locks_everything() -> None:
    (g,) = build([{"method": "StoplossGuard", "lookback_period": 60, "stop_duration": 40, "trade_limit": 3}])
    t = [trade(XRP, 30)]
    assert active([g], t, [XRP], NOW, 0) == []
    t += [trade(BCH, 100), trade(ETH, 30)]  # the BCH stop closed outside the window
    assert [x for x in active([g], t, [XRP, BCH, ETH, LTC], NOW, 0) if x.asset is None] == []
    t += [trade(LTC, 30)]
    (lock,) = [x for x in active([g], t, [], NOW, 0) if x.asset is None]
    assert lock.reason == "3 stoplosses in 60 min, locking for 40 minutes."
    assert lock.until == NOW - 30 * 60 + 40 * 60
    # five minutes after the lock ends it is gone by itself, though the same trades are still recent
    assert [x for x in active([g], t, [], lock.until + 300, 0) if x.asset is None] == []


def test_stoploss_guard_ignores_profitable_or_non_stop_exits() -> None:
    (g,) = build([{"method": "StoplossGuard", "lookback_period": 60, "stop_duration": 40, "trade_limit": 2}])
    t = [trade(XRP, 10, rate=1.05), trade(ETH, 10, reason="exit_signal"), trade(LTC, 10, reason="take_profit")]
    assert active([g], t, [], NOW, 0) == []
    t += [trade(BCH, 10, reason="trailing_stop_loss"), trade(XRP, 5)]
    assert any(x.asset is None for x in active([g], t, [], NOW, 0))


def test_stoploss_guard_per_pair_only() -> None:
    (g,) = build([{"method": "StoplossGuard", "lookback_period": 60, "stop_duration": 60, "trade_limit": 2,
                   "only_per_pair": True}])  # fmt: skip
    t = [trade(XRP, 20), trade(ETH, 10)]
    assert active([g], t, [XRP, ETH], NOW, 0) == []
    t += [trade(XRP, 5)]
    locks = active([g], t, [XRP, ETH], NOW, 0)
    assert [(x.name, x.asset) for x in locks] == [("StoplossGuard", XRP)]


def test_cooldown_locks_the_pair_after_any_close() -> None:
    (c,) = build([{"method": "CooldownPeriod", "stop_duration": 60, "lookback_period": 60}])
    t = [trade(XRP, 30, reason="exit_signal", rate=1.2)]
    (lock,) = active([c], t, [XRP, ETH], NOW, 0)
    assert (lock.asset, lock.reason, lock.until) == (XRP, "Cooldown period for 60 minutes.", NOW + 30 * 60)


def test_cooldown_unlock_at_a_fixed_time() -> None:
    (c,) = build([{"method": "CooldownPeriod", "unlock_at": "13:00", "lookback_period": 120}])
    (lock,) = active([c], [trade(XRP, 30)], [XRP], NOW, 0)
    assert lock.reason == "Cooldown period until 13:00."
    assert lock.until == int(datetime(2026, 11, 29, 13, 0, tzinfo=UTC).timestamp())
    (early,) = build([{"method": "CooldownPeriod", "unlock_at": "09:00", "lookback_period": 120}])
    (next_day,) = active([early], [trade(XRP, 30)], [XRP], NOW, 0)
    assert next_day.until == int(datetime(2026, 11, 30, 9, 0, tzinfo=UTC).timestamp())


def test_low_profit_pairs() -> None:
    (lp,) = build([{"method": "LowProfitPairs", "lookback_period": 400, "stop_duration": 300, "trade_limit": 2,
                    "required_profit": 0.0}])  # fmt: skip
    t = [trade(XRP, 300, rate=0.9)]
    assert active([lp], t, [XRP], NOW, 0) == []  # one trade, two needed
    t += [trade(XRP, 200, rate=1.05)]
    (lock,) = active([lp], t, [XRP, ETH], NOW, 0)
    assert (
        lock.asset == XRP
        and lock.reason.startswith("-0.05")
        and "< 0.0 in 400 minutes, locking for 300 minutes." in lock.reason
    )
    t += [trade(XRP, 100, rate=1.2)]
    assert active([lp], t, [XRP], NOW, 0) == []  # summed profit +0.15 clears the bar


def test_max_drawdown_ratio_mode() -> None:
    (md,) = build([{"method": "MaxDrawdown", "lookback_period": 1000, "stop_duration": 600, "trade_limit": 3,
                    "max_allowed_drawdown": 0.15}])  # fmt: skip
    t = [trade(XRP, 900, rate=1.1), trade(ETH, 900, rate=1.1), trade(LTC, 900, rate=1.1)]
    assert active([md], t, [], NOW, 0) == []  # no losing trade
    t += [trade(XRP, 400, rate=0.9)]
    assert active([md], t, [], NOW, 0) == []  # a 0.1 fall, under 0.15
    t += [trade(XRP, 1100, rate=0.5)]
    assert active([md], t, [], NOW, 0) == []  # outside the lookback
    t += [trade(BCH, 300, rate=0.9), trade(ETH, 200, rate=0.9)]
    (lock,) = active([md], t, [], NOW, 0)
    assert lock.asset is None and lock.until == NOW - 200 * 60 + 600 * 60
    assert lock.reason.endswith("passed 0.15 in 1000 minutes, locking for 600 minutes.")


def test_max_drawdown_series_matches_freqtrade() -> None:
    # running sums 0.1, 0.2, -0.1, -0.05, -0.15 against a high of 0.2: the worst fall is 0.35, at the end
    assert max_drawdown([0.1, 0.1, -0.3, 0.05, -0.1]) == pytest.approx(0.35)
    # nothing but losses: the zero row is the high
    assert max_drawdown([-0.05, -0.05]) == pytest.approx(0.1)
    # relative to a balance: 1,000 up 100 to 1,100, then down 220: 20% of the peak
    assert max_drawdown([100.0, -220.0], 1000.0, relative=True) == pytest.approx(0.2)
    with pytest.raises(ValueError):
        max_drawdown([])


def test_max_drawdown_equity_mode_counts_profit_before_the_window() -> None:
    md = MaxDrawdown({"lookback_period": 60, "stop_duration": 60, "trade_limit": 1, "max_allowed_drawdown": 0.1,
                      "calculation_mode": "equity"})  # fmt: skip
    # 15 lost on a balance of 100 is 15%; with 100 made before the window it is 7.5%
    lost = ClosedTrade(XRP, NOW - 600, 1, "0x", 1, 115, 100, "stop_loss")
    assert md.global_stop([lost], NOW, 100) is not None
    won = ClosedTrade(ETH, NOW - 7200, 1, "0x", 1, 100, 200, "take_profit")
    assert md.global_stop([won, lost], NOW, 100) is None


def test_parameters_are_checked_where_the_source_left_a_todo() -> None:
    bad: list[dict[str, object]] = [
        {"method": "MaxDrawdown", "max_allowed_drawdown": 0.0},
        {"method": "MaxDrawdown", "max_allowed_drawdown": 1.5},
        {"method": "MaxDrawdown", "max_allowed_drawdown": 0.1, "calculation_mode": "bogus"},
        {"method": "StoplossGuard", "trade_limit": 0},
        {"method": "CooldownPeriod", "stop_duration": 10, "unlock_at": "10:00"},
        {"method": "CooldownPeriod", "unlock_at": "25:00"},
        {"method": "CooldownPeriod", "stop_duration_candles": 3},
        {"method": "CooldownPeriod", "lookback_period": 0},
        {"method": "Nope"},
    ]
    for cfg in bad:
        with pytest.raises(ProtectionConfigError):
            build([cfg])
    assert isinstance(build([{"method": "StoplossGuard"}])[0], StoplossGuard)
    assert isinstance(build([{"method": "LowProfitPairs"}])[0], LowProfitPairs)


def test_the_vault_ladder_is_a_protection_while_it_lasts() -> None:
    assert ladder_lock(0, NOW + 60, NOW) is None
    assert ladder_lock(2, NOW - 1, NOW) is None
    lock = ladder_lock(2, NOW + 3600, NOW)
    assert lock is not None and lock.asset is None and "step 2" in lock.reason
    assert lock.protection() == Protection("LossLadder", lock.reason, NOW + 3600, None)
