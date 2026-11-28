"""Properties that hold for every input, not only the examples: no ruling grows or turns a trade, every ruling
replays to its hash, reductions pass every limit on adding risk, and every limit the vault stores is read."""

from __future__ import annotations

import dataclasses
import random
from decimal import Decimal
from typing import Any

from hypothesis import given, settings
from hypothesis import strategies as st

from daruma_core.chain.pricing import sqrt_price_at_tick
from daruma_core.chain.vault import Mandate, mandate_hash
from daruma_core.kernel.gates import post_buy_holds
from daruma_core.kernel.kernel import protective, replay, rule
from daruma_core.kernel.types import Facts, Proposal, Protection, Simulation
from daruma_core.risk.circuit import Activation
from kbuild import MANDATE, NOW, TICK, USD, facts, holding, pool, proposal, quote_for, vault

TERMINAL_GATES = {1, 2, 3, 4, 5, 7}


@st.composite
def cases(draw: st.DrawFn) -> tuple[Proposal, Facts]:
    buy = draw(st.booleans())
    held = draw(st.integers(min_value=0, max_value=3_000)) * 10**18
    amount = draw(st.integers(min_value=1, max_value=50 * USD)) if buy else draw(st.integers(1, 4_000 * 10**18))
    p = proposal(
        buy=buy,
        amount_in=amount,
        prob_bps=draw(st.integers(0, 10_000)),
        edge_bps=draw(st.integers(-500, 2_000)),
        from_model=draw(st.booleans()),
    )
    m = dataclasses.replace(
        MANDATE,
        max_trade_quote=draw(st.integers(0, 100 * USD)),
        daily_notional_quote=draw(st.integers(0, 500 * USD)),
        max_trades_per_day=draw(st.integers(0, 20)),
        max_asset_bps=draw(st.integers(0, 10_000)),
        min_cash_bps=draw(st.integers(0, 10_000)),
        max_impact_bps=draw(st.integers(0, 500)),
        min_trade_prob_bps=draw(st.integers(0, 10_000)),
    )
    h = holding(held) if held else {}
    v = vault(
        mandate=m,
        ladder_step=draw(st.integers(0, 3)),
        size_tier_bps=draw(st.sampled_from([0, 2_500, 5_000, 7_500, 10_000])),
        day_trades=draw(st.integers(0, 12)),
        day_notional=draw(st.integers(0, 200 * USD)),
        day_cost=draw(st.integers(0, 3 * USD)),
        last_trade_at=draw(st.sampled_from([0, NOW - 100, NOW - 10_000])),
        paused=draw(st.booleans()) and draw(st.booleans()),
        entries_paused=draw(st.booleans()) and draw(st.booleans()),
        **h,
    )
    spot = TICK + draw(st.integers(-300, 300))
    impact = draw(st.integers(0, 600))
    pl = pool(
        twap_tick=draw(st.sampled_from([TICK, TICK, None])),
        spot_tick=spot,
        spot_sqrt=sqrt_price_at_tick(spot),
        ref_tick=TICK + draw(st.integers(-500, 500)),
        ref_fresh=draw(st.booleans()) or draw(st.booleans()),
        ref_age_s=draw(st.integers(0, 60)),
        token_certified=draw(st.booleans()) or draw(st.booleans()),
    )
    f = facts(
        p,
        vault=v,
        pool=pl,
        quote=draw(st.sampled_from([quote_for(p, spot=spot), quote_for(p, impact_bps=impact, spot=spot), None])),
        simulation=draw(st.sampled_from([Simulation(True, None, 0), Simulation(False, "Cooldown(1)", 0), None])),
        breaker=draw(st.sampled_from(list(Activation))),
        drawdown=Decimal(draw(st.integers(0, 1_500))) / 10_000,
        consecutive_rejections=draw(st.integers(0, 7)),
        protections=draw(st.sampled_from([(), (Protection("stop guard", "two stops", NOW + 60),)])),
        snapshot_age_s=draw(st.integers(0, 40)),
    )
    return p, f


@settings(max_examples=1_500, deadline=None)
@given(cases())
def test_no_input_makes_a_trade_larger_or_turns_it(case: tuple[Proposal, Facts]) -> None:
    p, f = case
    r = rule(p, f)
    assert 0 <= r.approved_amount_in <= p.amount_in
    assert r.proposal == p, "the ruling holds the proposal unchanged, so its side cannot turn"
    for v in r.verdicts:
        assert v.ceiling is None or r.approved_amount_in <= v.ceiling
    r.verify()
    replay(p, f, r)
    if p.buy and r.approved:
        assert post_buy_holds(f, r.approved_amount_in), "an approved buy passes the vault's own post-buy check"


@settings(max_examples=800, deadline=None)
@given(cases())
def test_a_reduction_is_blocked_only_by_what_blocks_every_trade(case: tuple[Proposal, Facts]) -> None:
    p, f = case
    if p.buy:
        return
    r = rule(p, f)
    if r.approved_amount_in < min(p.amount_in, f.vault.position.qty):
        assert r.binding_gate in TERMINAL_GATES, r.binding_reason


def test_a_seeded_sweep_never_breaks_an_invariant() -> None:
    """T2's seeded sweep (``tests/kernel/test_invariants.py``): many random cases, reproducible from the seed."""
    rng = random.Random(20261128)
    for _ in range(3_000):
        buy = rng.random() < 0.6
        p = proposal(buy=buy, amount_in=rng.randint(1, 40 * USD) if buy else rng.randint(1, 10**21),
                     prob_bps=rng.randint(4_000, 9_000), edge_bps=rng.randint(-100, 600),
                     from_model=rng.random() < 0.5)  # fmt: skip
        h = holding(rng.randint(1, 2_000) * 10**18) if rng.random() < 0.5 else {}
        f = facts(p, vault=vault(day_notional=rng.randint(0, 120 * USD), ladder_step=rng.randint(0, 3), **h),
                  drawdown=Decimal(rng.randint(0, 1_200)) / 10_000)  # fmt: skip
        r = rule(p, f)
        assert 0 <= r.approved_amount_in <= p.amount_in
        r.verify()


# ------------------------------------------------------------------------------------------------ every limit is read

READ: set[str] = set()
FIELDS = frozenset(Mandate.field_names())


class _Tracking(Mandate):
    """The vault's mandate, recording each field a ruling or the protective check reads."""

    def __getattribute__(self, name: str) -> Any:
        if name in FIELDS:
            READ.add(name)
        return super().__getattribute__(name)


def test_every_limit_the_vault_stores_is_read() -> None:
    READ.clear()
    m = _Tracking(**{n: object.__getattribute__(MANDATE, n) for n in FIELDS})
    assert mandate_hash(m) == mandate_hash(MANDATE)
    READ.clear()  # the hash reads every field to encode it; only the rules' own reads count
    h = holding()
    v_empty = vault(mandate=m, mandate_hash_on_chain="0x" + mandate_hash(MANDATE).hex())
    v_held = vault(mandate=m, mandate_hash_on_chain="0x" + mandate_hash(MANDATE).hex(), **h)
    buy = proposal()
    sell = proposal(buy=False, amount_in=h["asset_balance"])
    rule(buy, facts(buy, vault=v_empty))
    rule(sell, facts(sell, vault=v_held))
    assert protective(facts(sell, vault=v_held)) is None
    # a position bought 10% above today's value: its stop-loss is due, and the exit's floor reads the exit slippage
    stopped = dataclasses.replace(h["position"], cost_quote=h["position"].cost_quote * 11 // 10)
    v_stopped = dataclasses.replace(v_held, position=stopped)
    assert protective(facts(sell, vault=v_stopped)) is not None
    missing = FIELDS - READ
    assert not missing, f"stored limits no ruling reads: {sorted(missing)}"
