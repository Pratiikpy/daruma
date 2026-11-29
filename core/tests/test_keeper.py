"""The keeper's duties on recorded facts: every edge of the feed's bounds, a down reference, due, overdue and unrevealed
decisions, the day, a fired stop inside and after the grace, and the alerts."""

from __future__ import annotations

import pytest

from daruma_core.chain.pricing import StopReason, exit_floor
from daruma_core.keeper.duties import (
    MIN_MOVE_TICKS,
    SETTLE_PER_PASS,
    STOP_GRACE_S,
    FeedState,
    KeeperState,
    OpenDecision,
    Position,
    Target,
    day_duty,
    owner_exit_min_out,
    reference_duty,
    settlement_duty,
    stop_duty,
    watch,
)

POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
NOW = 1_795_863_500
FEED = FeedState(enabled=True, max_step_ticks=500, max_hour_ticks=2000, min_interval=0, max_age=86_400,
                 tick=-301_600, updated_at=NOW - 60, budget=2000)  # fmt: skip


def ok(tick: int) -> Target:
    return Target(tick, "ok", "3 agreeing venues")


def test_the_reference_steps_toward_the_world_and_never_past_the_feeds_step() -> None:
    acts, _ = reference_duty(POOL, FEED, ok(-301_524), NOW)
    assert acts[0].terms == {"kind": "refUpdate", "pool": POOL, "tick": -301_524}
    far, alerts = reference_duty(POOL, FEED, ok(-300_000), NOW)
    assert far[0].terms["tick"] == FEED.tick + FEED.max_step_ticks
    assert any("allows 500" in a.reason for a in alerts)


def test_the_hourly_budget_refills_with_time_and_binds_when_spent() -> None:
    spent = FeedState(**{**FEED.__dict__, "budget": 0, "updated_at": NOW - 360})
    acts, _ = reference_duty(POOL, spent, ok(-300_000), NOW)
    assert acts[0].terms["tick"] == FEED.tick + 2000 * 360 // 3600  # 200 ticks refilled in six minutes


def test_the_interval_and_a_small_move_wait_but_age_forces_a_refresh() -> None:
    soon = FeedState(**{**FEED.__dict__, "min_interval": 600})
    assert reference_duty(POOL, soon, ok(-301_000), NOW)[0] == []
    assert reference_duty(POOL, FEED, ok(FEED.tick + MIN_MOVE_TICKS - 1), NOW)[0] == []
    old = FeedState(**{**FEED.__dict__, "updated_at": NOW - 50_000})
    refresh, _ = reference_duty(POOL, old, ok(FEED.tick), NOW)
    assert refresh[0].terms["tick"] == FEED.tick and "stale" in refresh[0].reason


def test_a_down_reference_is_never_written_and_says_when_buying_stops() -> None:
    acts, alerts = reference_duty(POOL, FEED, Target(None, "down", "the venues are split"), NOW)
    assert acts == [] and "buying stops" in alerts[0].reason
    acts, alerts = reference_duty(POOL, FEED, Target(-301_590, "degraded", "2 agreeing venues"), NOW)
    assert acts and any("degraded" in a.reason for a in alerts)
    off = FeedState(**{**FEED.__dict__, "enabled": False})
    assert reference_duty(POOL, off, ok(-301_590), NOW)[0] == []


def test_decisions_are_settled_at_their_horizon_oldest_first_and_overdue_ones_alert() -> None:
    due = OpenDecision(3, "revealed", NOW - 4_000, 3_600)
    late = OpenDecision(1, "revealed", NOW - 10_000, 3_600)
    early = OpenDecision(5, "revealed", NOW - 100, 3_600)
    acts, alerts = settlement_duty([due, early, late], NOW)
    assert [a.terms for a in acts] == [{"kind": "settle", "id": 1}, {"kind": "settle", "id": 3}]
    assert [a.kind for a in alerts] == ["settlement"] and "1 decision(s)" in alerts[0].reason


def test_unrevealed_decisions_wait_out_the_reveal_grace_and_each_pass_is_bounded() -> None:
    week = 7 * 86_400
    waiting = OpenDecision(2, "committed", NOW - week - 86_000, 3_600)
    expired = OpenDecision(4, "committed", NOW - week - 86_401, 3_600)
    acts, _ = settlement_duty([waiting, expired], NOW)
    assert [a.terms for a in acts] == [{"kind": "settleUnrevealed", "id": 4}]
    many = [OpenDecision(i, "revealed", NOW - 5_000, 3_600) for i in range(20)]
    assert len(settlement_duty(many, NOW)[0]) == SETTLE_PER_PASS


def test_the_day_is_rolled_only_when_the_vault_has_not() -> None:
    assert day_duty(NOW // 86_400 - 1, NOW)[0].terms == {"kind": "checkpoint"}
    assert day_duty(NOW // 86_400, NOW) == []


def test_a_fired_stop_waits_for_the_agent_then_the_keeper_takes_it() -> None:
    p = Position("0xB210D2120d57b758EE163cFfb43e73728c471Cf1", 10**20, StopReason.STOP_LOSS)
    acts, _, state = stop_duty([p], KeeperState(), NOW)
    assert acts == [] and state.fired_since == {p.asset: NOW}
    acts, _, state = stop_duty([p], state, NOW + STOP_GRACE_S - 1)
    assert acts == []
    acts, _, _ = stop_duty([p], state, NOW + STOP_GRACE_S)
    assert acts[0].terms == {"kind": "stopOut", "asset": p.asset, "maxSliceIn": p.qty}
    cleared, _, state = stop_duty([Position(p.asset, 0, StopReason.NONE)], state, NOW + 999)
    assert cleared == [] and state.fired_since == {}


@pytest.mark.parametrize("reason", [StopReason.DEAD_MAN, StopReason.HALT])
def test_a_silent_agent_or_a_halt_is_closed_out_at_once(reason: StopReason) -> None:
    p = Position("0xB210D2120d57b758EE163cFfb43e73728c471Cf1", 10**20, reason)
    acts, _, _ = stop_duty([p], KeeperState(), NOW)
    assert acts and acts[0].terms["kind"] == "stopOut"


def test_the_watch_raises_what_a_stranger_would_want_to_know() -> None:
    quiet = watch(agent_heartbeat=NOW - 60, heartbeat_timeout=7_200, spot_tick=-301_629, ref_tick=-301_524,
                  ref_fresh=True, max_ref_dev=300, keeper_last_pass=NOW - 30, pass_every_s=30, now=NOW)  # fmt: skip
    assert quiet == []
    loud = watch(agent_heartbeat=NOW - 4_000, heartbeat_timeout=7_200, spot_tick=-301_000, ref_tick=-301_524,
                 ref_fresh=True, max_ref_dev=300, keeper_last_pass=NOW - 500, pass_every_s=30, now=NOW)  # fmt: skip
    assert {a.kind for a in loud} == {"agent", "keeper", "price"}
    stale = watch(agent_heartbeat=0, heartbeat_timeout=7_200, spot_tick=0, ref_tick=0, ref_fresh=False,
                  max_ref_dev=300, keeper_last_pass=0, pass_every_s=30, now=NOW)  # fmt: skip
    assert any("stale" in a.reason for a in stale)


def test_the_owners_exit_floor_is_valued_at_the_world() -> None:
    m = owner_exit_min_out(asset_is_token0=True, fee=3_000, ref_tick=-301_524, qty=10**21, exit_slip_bps=100)
    assert m == exit_floor(True, 3_000, -301_524, 10**21, 100) and m > 0


def test_review_1_a_move_of_nothing_is_never_written_unless_the_feed_ages_or_a_settlement_is_due() -> None:
    spent = FeedState(**{**FEED.__dict__, "budget": 0, "updated_at": NOW - 30, "max_hour_ticks": 100})
    acts, alerts = reference_duty(POOL, spent, ok(-291_600), NOW)
    assert acts == [], "a zero-tick write would restart the refill clock and freeze the reference"
    assert any("allows 0" in a.reason for a in alerts)
    forced, _ = reference_duty(POOL, spent, ok(-291_600), NOW, settle_due=True)
    assert forced and forced[0].terms["tick"] == spent.tick and "settlement" in forced[0].reason
    calm, _ = reference_duty(POOL, FEED, ok(FEED.tick + 2), NOW, settle_due=True)
    assert calm and calm[0].terms["tick"] == FEED.tick + 2, "a settlement due writes even a small move"


def test_review_6_a_stop_the_vault_would_refuse_is_not_sent_and_says_only_the_owner_can_exit() -> None:
    p = Position("0xB210D2120d57b758EE163cFfb43e73728c471Cf1", 10**20, StopReason.DEAD_MAN,
                 refused="the world price is stale (ReferenceStale)")  # fmt: skip
    acts, alerts, _ = stop_duty([p], KeeperState(), NOW)
    assert acts == [] and "only the owner can exit" in alerts[0].reason


def test_review_7_every_overdue_decision_alerts_and_the_oldest_open_is_named() -> None:
    many = [OpenDecision(i, "revealed", NOW - 9_000, 3_600) for i in range(20)]
    acts, alerts = settlement_duty(many, NOW, oldest_open=0)
    assert len(acts) == SETTLE_PER_PASS
    assert "20 decision(s)" in alerts[0].reason and "oldest open is 0" in alerts[0].reason
    never = watch(agent_heartbeat=0, heartbeat_timeout=7_200, spot_tick=0, ref_tick=0, ref_fresh=True,
                  max_ref_dev=300, keeper_last_pass=NOW, pass_every_s=30, now=NOW)  # fmt: skip
    assert any("never sent a heartbeat" in a.reason for a in never)


def test_reconcile_duty_pauses_on_a_shortfall_and_books_a_surplus() -> None:
    """PRD P10: what the keeper does with each token's balance against the vault's book, at every block."""
    from daruma_core.keeper.duties import Balance, reconcile_duty

    assert reconcile_duty([Balance("0xa", 10, 10), Balance("0xb", 0, 0)], 100) == ([], [])
    acts, alerts = reconcile_duty([Balance("0xa", 7, 10), Balance("0xb", 12, 10), Balance("0xc", 1, 1)], 100)
    assert [a.terms for a in acts] == [{"kind": "reconcile", "token": "0xa"}, {"kind": "reconcile", "token": "0xb"}]
    assert alerts[0].reason == "3 of 0xa left the vault outside its book: entries pause on chain now"
    assert alerts[1].reason == "2 of 0xb was sent into the vault: it is booked as the owner's"
    assert all(a.kind == "balance" and a.at == 100 for a in alerts)
