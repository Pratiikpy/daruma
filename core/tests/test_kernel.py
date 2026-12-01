"""The kernel gate by gate: each refuses or narrows exactly when its rule says, names itself as binding, and lets a
reduction through unless the vault itself would refuse every trade."""

from __future__ import annotations

import dataclasses
from collections.abc import Callable
from decimal import Decimal
from typing import Any

import pytest

from daruma_core.chain.pricing import PositionView, StopReason, sqrt_price_at_tick, value_at_tick
from daruma_core.chain.vault import mandate_hash
from daruma_core.kernel.gates import post_buy_holds
from daruma_core.kernel.kernel import clipped, exit_terms, protective, replay, rule
from daruma_core.kernel.types import Facts, GateStatus, KernelError, Protection, Ruling, Simulation
from daruma_core.risk.circuit import Activation
from kbuild import NOW, TICK, USD, facts, holding, mandate, pool, proposal, qty_worth, quote_for, vault


def _binding(r: Ruling) -> int | None:
    return r.binding_gate


def test_a_healthy_buy_is_approved_whole_by_every_gate() -> None:
    r = rule(proposal(), facts())
    assert r.approved_amount_in == 10 * USD
    assert r.binding_gate is None
    assert [v.gate for v in r.verdicts] == list(range(1, 14))
    assert all(v.status is GateStatus.PASSED for v in r.verdicts), [v for v in r.verdicts if v.status != "PASSED"]
    r.verify()


# (name, gate expected to bind, how the facts change) for conditions that refuse a buy and leave a sell alone
REFUSE_BUY: list[tuple[str, int, Callable[[Facts], Facts]]] = [
    ("breaker halted", 1, lambda f: dataclasses.replace(f, breaker=Activation.HALTED)),
    ("world price old off chain", 3, lambda f: dataclasses.replace(f, pool=pool(ref_age_s=45))),
    ("heartbeat half gone", 3, lambda f: dataclasses.replace(f, vault=_v(f, last_heartbeat=NOW - 4_000))),
    ("sell-only pool", 4, lambda f: dataclasses.replace(f, pool=_pool_cfg(f, sell_only=True))),
    ("token not certified", 4, lambda f: dataclasses.replace(f, pool=pool(token_certified=False))),
    ("re-entry blocked", 4, lambda f: dataclasses.replace(f, vault=_v(f, position=_pos(f, reentry_after=NOW + 60)))),
    ("spot off the world price", 7, lambda f: dataclasses.replace(f, pool=pool(ref_tick=TICK - 400))),
    ("day's cost bound", 7, lambda f: dataclasses.replace(f, vault=_v(f, day_cost=2 * USD))),
    ("trades per day (policy)", 8, lambda f: dataclasses.replace(f, vault=_v(f, day_trades=4))),
    ("cooldown", 8, lambda f: dataclasses.replace(f, vault=_v(f, last_trade_at=NOW - 100))),
    ("daily loss latched", 9, lambda f: dataclasses.replace(f, vault=_v(f, loss_day=NOW // 86_400))),
    ("daily loss live", 9, lambda f: dataclasses.replace(f, vault=_v(f, nav=189 * USD))),
    ("ladder top step", 6, lambda f: dataclasses.replace(f, vault=_v(f, ladder_step=3))),
    ("drawdown at halt", 9, lambda f: dataclasses.replace(f, drawdown=Decimal("0.10"))),
    ("entries paused on chain", 10, lambda f: dataclasses.replace(f, vault=_v(f, entries_paused=True))),
    ("breaker reduce-only", 10, lambda f: dataclasses.replace(f, breaker=Activation.REDUCE_ONLY)),
    ("protection in force", 10, lambda f: dataclasses.replace(f, protections=(Protection("cooldown", "x", NOW + 9),))),
    ("rejections in a row", 10, lambda f: dataclasses.replace(f, consecutive_rejections=5)),
    ("no edge after costs", 12, lambda f: f),  # the proposal's edge is set below
]

# conditions under which the vault refuses every agent trade: a sell is refused too
TERMINAL: list[tuple[str, int, Callable[[Facts], Facts]]] = [
    ("engine halted", 1, lambda f: dataclasses.replace(f, engine_halted="CONFLICT")),
    ("vault paused", 1, lambda f: dataclasses.replace(f, vault=_v(f, paused=True))),
    ("mandate hash differs", 2, lambda f: dataclasses.replace(f, vault=_v(f, mandate_hash_on_chain="0x" + "00" * 32))),
    ("mandate expired", 2, lambda f: dataclasses.replace(f, now=f.vault.mandate.expiry + 1)),
    ("agent expired", 2, lambda f: dataclasses.replace(f, vault=_v(f, agent_expiry=NOW - 1))),
    ("no agent", 2, lambda f: dataclasses.replace(f, vault=_v(f, agent="0x" + "00" * 20))),
    ("world price stale on chain", 3, lambda f: dataclasses.replace(f, pool=pool(ref_fresh=False))),
    ("no TWAP", 3, lambda f: dataclasses.replace(f, pool=pool(twap_tick=None))),
    ("pool not listed", 4, lambda f: dataclasses.replace(f, pool=_pool_cfg(f, enabled=False))),
    ("code changed", 4, lambda f: dataclasses.replace(f, pool=pool(code_unchanged=False))),
    ("pool locked", 4, lambda f: dataclasses.replace(f, pool=pool(unlocked=False))),
    ("liquidity too low", 4, lambda f: dataclasses.replace(f, pool=pool(liquidity=1))),
    ("simulation reverted", 5, lambda f: dataclasses.replace(f, simulation=Simulation(False, "Cooldown(1)", 0))),
    ("spot off the TWAP", 7, lambda f: dataclasses.replace(f, pool=pool(spot_tick=TICK + 400))),
]


def _v(f: Facts, **changes: Any) -> Any:
    return dataclasses.replace(f.vault, **changes)


def _pos(f: Facts, **changes: Any) -> PositionView:
    return dataclasses.replace(f.vault.position, **changes)


def _pool_cfg(f: Facts, **changes: Any) -> Any:
    return dataclasses.replace(f.pool, config=dataclasses.replace(f.pool.config, **changes))


def _sell_facts() -> tuple[Any, Facts]:
    sell = proposal(buy=False, amount_in=50 * 10**18)
    return sell, facts(sell, vault=vault(**holding()))


@pytest.mark.parametrize(("name", "gate", "change"), REFUSE_BUY, ids=[c[0] for c in REFUSE_BUY])
def test_each_limit_on_adding_risk_refuses_a_buy_and_names_itself(
    name: str, gate: int, change: Callable[[Facts], Facts]
) -> None:
    buy = proposal(edge_bps=20) if name == "no edge after costs" else proposal()
    r = rule(buy, change(facts(buy)))
    assert r.approved_amount_in == 0, r.binding_reason
    assert r.binding_gate == gate, r.binding_reason


@pytest.mark.parametrize(("name", "gate", "change"), REFUSE_BUY, ids=[c[0] for c in REFUSE_BUY])
def test_no_limit_on_adding_risk_blocks_a_reduction(name: str, gate: int, change: Callable[[Facts], Facts]) -> None:
    sell, f = _sell_facts()
    r = rule(sell, change(f))
    assert r.approved_amount_in == sell.amount_in, f"{name}: {r.binding_reason}"


@pytest.mark.parametrize(("name", "gate", "change"), TERMINAL, ids=[c[0] for c in TERMINAL])
def test_what_the_vault_refuses_for_every_trade_is_refused_for_a_sell_too(
    name: str, gate: int, change: Callable[[Facts], Facts]
) -> None:
    for p, f in (_sell_facts(), (proposal(), facts())):
        r = rule(p, change(f))
        assert r.approved_amount_in == 0, f"{name}: {r.binding_reason}"
        assert r.binding_gate == gate, r.binding_reason


def test_a_probability_below_the_mandate_is_refused_for_both_sides() -> None:
    for p, f in (_sell_facts(), (proposal(), facts())):
        low = dataclasses.replace(p, prob_bps=5_000)
        assert rule(low, f).binding_gate == 2


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"mandate": mandate(max_trade_quote=4 * USD)}, 4 * USD),
        ({"size_tier_bps": 2_500}, 5 * USD),
        ({"ladder_step": 2, "mandate": mandate(max_trade_quote=16 * USD)}, 8 * USD),
        ({"ladder_step": 2, "size_tier_bps": 5_000}, 5 * USD),
        ({"day_notional": 97 * USD}, 3 * USD),
        ({"agent_spent_quote": 1_000 * USD - 7 * USD}, 7 * USD),
    ],
)
def test_size_limits_cap_a_buy_at_the_vaults_own_numbers(changes: dict[str, Any], expected: int) -> None:
    v = vault(**changes)
    p = proposal()
    r = rule(p, facts(p, vault=v))
    assert r.approved_amount_in == expected, r.binding_reason
    assert r.binding_gate in {6, 9}
    assert clipped(r)


def test_the_cash_floor_is_the_vaults_own_post_buy_check() -> None:
    p = proposal()
    f = facts(p, vault=vault(quote_balance=66 * USD, nav=200 * USD))
    r = rule(p, f)
    assert r.binding_gate == 6
    assert post_buy_holds(f, r.approved_amount_in) and not post_buy_holds(f, r.approved_amount_in + 1)


def test_the_asset_weight_limit_counts_what_is_already_held() -> None:
    h = holding(qty=qty_worth(114))  # about 114 USDT of WHSK in a 200 USDT vault, cap 60% = 120
    held = value_at_tick(True, TICK, h["asset_balance"])
    p = proposal(amount_in=19 * USD)
    f = facts(p, vault=vault(**h))
    f = dataclasses.replace(f, leash=dataclasses.replace(f.leash, baseline_asset_bps=9_000))
    r = rule(p, f)
    # the vault's check after the buy, floored as the vault floors it: near the naive 120 - held, and exact at the edge
    assert abs(r.approved_amount_in - (120 * USD - held)) < USD // 10
    assert r.binding_gate == 6
    assert post_buy_holds(f, r.approved_amount_in) and not post_buy_holds(f, r.approved_amount_in + 1)


def test_a_sell_never_spends_more_than_the_position() -> None:
    sell, f = _sell_facts()
    big = dataclasses.replace(sell, amount_in=f.vault.position.qty * 2)
    f = dataclasses.replace(f, quote=quote_for(big))
    r = rule(big, f)
    assert r.approved_amount_in == f.vault.position.qty
    assert r.binding_gate == 6


def test_high_impact_is_scaled_down_never_up() -> None:
    p = proposal()
    f = facts(p, quote=quote_for(p, impact_bps=400))
    r = rule(p, f)
    assert r.binding_gate == 7
    assert 0 < r.approved_amount_in < p.amount_in // 4


def test_the_drawdown_ladder_is_the_stricter_of_the_vault_and_argus() -> None:
    p = proposal(amount_in=20 * USD)
    at_three_pct = rule(p, facts(p, drawdown=Decimal("0.03")))  # ARGUS x0.75 from 2%, the vault not until 4%
    assert at_three_pct.approved_amount_in == 15 * USD
    assert at_three_pct.binding_gate == 9


def test_the_model_may_only_add_a_bounded_tilt_halved_in_a_downtrend() -> None:
    h = holding(qty=qty_worth(54))  # about 54 USDT held: the 30% baseline is nearly full
    held = value_at_tick(True, TICK, h["asset_balance"])
    rules_only = proposal(amount_in=20 * USD, from_model=False)
    model = dataclasses.replace(rules_only, from_model=True)
    f = facts(rules_only, vault=vault(**h))
    room_rules = 60 * USD - held
    assert rule(rules_only, f).approved_amount_in == room_rules
    assert rule(model, f).approved_amount_in == min(20 * USD, 80 * USD - held)
    down = dataclasses.replace(f, leash=dataclasses.replace(f.leash, downtrend=True))
    assert rule(model, down).approved_amount_in == 70 * USD - held
    assert rule(model, down).binding_gate == 11


def test_sizing_uses_a_fixed_small_fraction_until_calibration_has_earned_more() -> None:
    p = proposal(amount_in=20 * USD)
    r = rule(p, facts(p, predictions=()))
    assert r.approved_amount_in == 10 * USD  # FIXED_FRACTION 5% of 200 USDT
    assert r.binding_gate == 11


def test_gas_above_its_share_refuses_a_buy() -> None:
    p = proposal(amount_in=USD)
    r = rule(p, facts(p, quote=quote_for(p, gas_cost_quote=30_000)))
    assert r.approved_amount_in == 0 and r.binding_gate == 12


def test_gas_is_judged_at_the_amount_the_trade_is_narrowed_to() -> None:
    """F9: gas is a floor on a trade's size. 0.3 USDT of gas is 150 bps of the 20 asked for, within the 200 allowed, but
    the cold start narrows the trade to 10, where the same gas is 300 bps: no trade, and the ruling says why. The edge
    (600 bps) is ample at either size, so gas alone decides."""
    p = proposal(amount_in=20 * USD, edge_bps=600)
    f = facts(p, predictions=(), quote=quote_for(p, gas_cost_quote=300_000))
    r = rule(p, f)
    assert r.approved_amount_in == 0 and r.binding_gate == 12
    assert "at the narrowed 10000000: gas is 300 bps of the trade" in r.binding_reason
    replay(p, f, r)
    # with gas a narrowed trade can carry, the narrowing stands
    f = facts(p, predictions=(), quote=quote_for(p, gas_cost_quote=100_000))
    r = rule(p, f)
    assert r.approved_amount_in == 10 * USD and r.binding_gate == 11


def test_a_large_buy_needs_the_owners_approval_of_exact_terms() -> None:
    from daruma_core.hashing import content_hash
    from daruma_core.kernel.types import Policy

    p = proposal(amount_in=15 * USD)
    pol = Policy(owner_approval_above_quote=12 * USD)
    r = rule(p, facts(p, policy=pol))
    assert r.approved_amount_in == 12 * USD and r.binding_gate == 13
    approved = rule(p, facts(p, policy=pol, owner_approved=content_hash(p)))
    assert approved.approved_amount_in == 15 * USD


def test_a_missing_input_is_not_evaluated_and_refuses_the_buy() -> None:
    p = proposal()
    for f in (facts(p, quote=None), facts(p, simulation=None), facts(p, snapshot_age_s=99)):
        r = rule(p, f)
        assert r.approved_amount_in == 0
        statuses = {v.status for v in r.verdicts}
        assert GateStatus.NOT_EVALUATED in statuses
        assert "NOT EVALUATED" in r.binding_reason


def test_every_gate_below_the_request_is_named_in_the_reason() -> None:
    p = proposal(amount_in=20 * USD)
    v = vault(day_notional=95 * USD, last_trade_at=NOW - 10)
    r = rule(p, facts(p, vault=v))
    assert r.binding_gate == 8
    assert "gate 6 size" in r.binding_reason


def test_rulings_replay_to_the_same_hash_and_a_changed_fact_changes_it() -> None:
    p = proposal()
    f = facts(p)
    r = rule(p, f)
    replay(p, f, r)
    other = dataclasses.replace(f, block_number=f.block_number + 1)
    with pytest.raises(KernelError):
        replay(p, other, r)


def test_a_ruling_cannot_be_built_larger_than_its_proposal() -> None:
    r = rule(proposal(), facts())
    with pytest.raises(KernelError):
        dataclasses.replace(r, approved_amount_in=r.proposal.amount_in + 1)
    with pytest.raises(KernelError):
        dataclasses.replace(r, approved_amount_in=1, binding_gate=None)
    tampered = dataclasses.replace(r, binding_reason="edited")
    with pytest.raises(KernelError):
        tampered.verify()


def test_bad_proposals_are_refused_outright() -> None:
    with pytest.raises(KernelError):
        rule(proposal(amount_in=0), facts())
    with pytest.raises(KernelError):
        rule(proposal(prob_bps=10_001), facts())


def test_the_mandate_hash_is_the_vaults_struct_hash() -> None:
    # MandateRules.structHash of the deploy script's first mandate shape, re-encoded independently field by field
    from eth_abi.abi import encode
    from eth_hash.auto import keccak

    from daruma_core.chain.vault import MANDATE_TYPEHASH, Mandate

    m = mandate()
    v = m.values()
    types = ["uint64", "uint64", "uint128", "uint128", "uint128", "uint16", "uint32", "uint16", "uint16", "uint16",
             "uint16", "uint16", "uint16", "uint16", "uint16", "uint16", "uint16", "uint32", "uint16", "uint16",
             "uint32", "uint32", "bool"]  # fmt: skip
    assert len(Mandate.field_names()) == len(types) == 23
    direct = keccak(encode(["bytes32", *types, "uint256", "uint256"], [MANDATE_TYPEHASH, *v, 0, 0]))
    assert mandate_hash(m) == direct


# ------------------------------------------------------------------------------------------------ protective


def _held_facts(**pos_changes: Any) -> Facts:
    h = holding()
    h["position"] = dataclasses.replace(h["position"], **pos_changes)
    return facts(proposal(buy=False, amount_in=h["asset_balance"]), vault=vault(**h))


def test_protective_finds_the_stop_loss_and_exits_through_stop_out() -> None:
    f = _held_facts()
    assert protective(f) is None
    cost = f.vault.position.cost_quote
    stopped = _held_facts(cost_quote=cost * 10_000 // 9_400)
    e = protective(stopped)
    assert e is not None and e.reason is StopReason.STOP_LOSS
    assert e.ready, e.why_not
    assert exit_terms(e) == {"kind": "stopOut", "asset": stopped.pool.config.asset, "maxSliceIn": e.max_slice_in}
    assert e.max_slice_in == stopped.vault.position.qty


@pytest.mark.parametrize(
    ("pool_changes", "why"),
    [
        ({"ref_fresh": False}, "ReferenceStale"),
        ({"ref_tick": TICK + 150}, "PoolOffReference"),
        ({"spot_tick": TICK - 150}, "SpotOffAnchor"),
    ],
)
def test_protective_says_when_the_vault_would_not_take_the_exit_from_the_agent(
    pool_changes: dict[str, Any], why: str
) -> None:
    cost = _held_facts().vault.position.cost_quote
    stopped = _held_facts(cost_quote=cost * 10_000 // 9_000)
    e = protective(dataclasses.replace(stopped, pool=pool(**pool_changes)))
    assert e is not None and not e.ready and why in e.why_not


# ------------------------------------------------------------------------------------------------ review findings


def test_the_post_buy_limits_hold_when_spot_sits_below_the_twap() -> None:
    """Review finding 1: bought below the TWAP, the asset is worth more than was paid; the vault's AssetCap counts
    it so. Every amount the kernel allows must pass the vault's own post-buy check."""
    h = holding(qty=qty_worth(108))  # about 108 USDT of WHSK
    spot = TICK - 140
    f0 = facts(proposal(), vault=vault(**h), pool=pool(spot_tick=spot, spot_sqrt=sqrt_price_at_tick(spot)))
    f0 = dataclasses.replace(f0, leash=dataclasses.replace(f0.leash, baseline_asset_bps=9_000))
    for amount in (USD, 5 * USD, 12 * USD, 19 * USD):
        p = proposal(amount_in=amount)
        f = dataclasses.replace(f0, quote=quote_for(p, spot=spot))
        r = rule(p, f)
        if r.approved:
            assert post_buy_holds(f, r.approved_amount_in)
            # and the vault's check, recomputed on the real output, agrees
            m = f.vault.mandate
            out = quote_for(dataclasses.replace(p, amount_in=r.approved_amount_in), spot=spot).amount_out
            held = value_at_tick(True, TICK, f.vault.asset_balance + out)
            nav_after = f.vault.quote_balance - r.approved_amount_in + held
            assert held * 10_000 // nav_after <= m.max_asset_bps


def test_a_buy_is_capped_at_the_vaults_twap_anchored_price_limit() -> None:
    """Review finding 2: spot already 60 ticks above the TWAP leaves 40 of the 100-tick limit for a buy."""
    spot = TICK + 60
    p = proposal(amount_in=10 * USD)
    pl = pool(spot_tick=spot, spot_sqrt=sqrt_price_at_tick(spot), ref_tick=spot)
    f = facts(p, pool=pl, quote=quote_for(p, impact_bps=60, spot=spot))
    r = rule(p, f)
    assert r.binding_gate == 7 and 0 < r.approved_amount_in < p.amount_in * 40 // 60
    at_limit = pool(spot_tick=TICK + 100, spot_sqrt=sqrt_price_at_tick(TICK + 100), ref_tick=TICK + 100)
    blocked = rule(p, facts(p, pool=at_limit, quote=quote_for(p, impact_bps=5, spot=TICK + 100)))
    assert blocked.approved_amount_in == 0 and blocked.binding_gate == 7


def test_a_sell_is_capped_at_the_price_limit_too() -> None:
    """Review finding 3: the vault's price limit applies to sells; a reduction is capped, not refused."""
    sell = proposal(buy=False, amount_in=2_000 * 10**18)
    f = facts(sell, vault=vault(**holding(qty=2_000 * 10**18)), quote=quote_for(sell, impact_bps=400))
    r = rule(sell, f)
    assert r.binding_gate == 7 and 0 < r.approved_amount_in < sell.amount_in // 3


def test_the_days_cost_is_counted_at_the_worst_fill_the_vault_accepts() -> None:
    """Review finding 5: a buy whose quoted cost fits but whose worst accepted fill would not is refused."""
    p = proposal(amount_in=20 * USD)
    f = facts(p, vault=vault(day_cost=2 * USD - 150_000))
    r = rule(p, f)
    assert r.approved_amount_in == 0 and r.binding_gate == 7, r.binding_reason


def test_a_day_the_vault_has_not_rolled_is_judged_by_todays_value() -> None:
    """Review finding 9: yesterday's opening value does not refuse today's first buy."""
    yesterday = NOW // 86_400 - 1
    v = vault(day=yesterday, day_start_nav=220 * USD, loss_day=yesterday)
    p = proposal()
    assert rule(p, facts(p, vault=v)).approved_amount_in == p.amount_in


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"mandate": mandate(max_holding=1_800)}, StopReason.TIME),
        ({"mandate": mandate(take_profit_bps=1)}, StopReason.NONE),
        ({"ladder_step": 3}, StopReason.HALT),
        ({"last_heartbeat": NOW - 8_000}, StopReason.DEAD_MAN),
    ],
)
def test_protective_mirrors_the_vaults_other_exit_rules(changes: dict[str, Any], reason: StopReason) -> None:
    h = holding()
    m = changes.pop("mandate", mandate())
    v = vault(mandate=m, **h, **changes)
    f = facts(proposal(buy=False), vault=v, pool=pool(spot_tick=TICK - 5, spot_sqrt=sqrt_price_at_tick(TICK - 5)))
    e = protective(f)
    assert (e.reason if e else StopReason.NONE) is reason


def test_a_protection_on_another_asset_does_not_block_this_one() -> None:
    """PRD P6: freqtrade's per-pair locks hold back their own asset only; a global lock holds back every buy."""
    asset = facts().pool.config.asset
    elsewhere = Protection("CooldownPeriod", "Cooldown period for 30 minutes.", NOW + 900, "0x" + "ab" * 20)
    here = Protection("CooldownPeriod", "Cooldown period for 30 minutes.", NOW + 900, asset.upper().replace("0X", "0x"))
    everywhere = Protection("StoplossGuard", "2 stoplosses in 1440 min, locking for 720 minutes.", NOW + 900, None)
    assert rule(proposal(), dataclasses.replace(facts(), protections=(elsewhere,))).binding_gate is None
    for lock in (here, everywhere):
        r = rule(proposal(), dataclasses.replace(facts(), protections=(lock,)))
        assert r.binding_gate == 10 and r.approved_amount_in == 0
        assert lock.reason in (r.binding_reason or "")
