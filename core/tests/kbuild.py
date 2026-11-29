"""Facts and proposals for the kernel's tests: one healthy vault on HSKSwap's WHSK/USDT pool, changed one field
at a time. The numbers are the deploy script's first mandate and the pool as the fork tests read it on mainnet at
block 30,751,000: tick -301,656, about 0.0806 USDT per HSK (WHSK is token0 with 18 decimals, USDT has 6)."""

from __future__ import annotations

import dataclasses
from decimal import Decimal
from typing import Any

from daruma_core.chain.pricing import PositionView, asset_for_quote, sqrt_price_at_tick, value_at_tick
from daruma_core.chain.vault import Mandate, PoolConfig, mandate_hash
from daruma_core.kernel.types import (
    Facts,
    Leash,
    PoolFacts,
    Proposal,
    QuoteFacts,
    Simulation,
    VaultFacts,
)
from daruma_core.risk.calibration import Prediction
from daruma_core.risk.circuit import Activation

POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"
USDT = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"
VAULT = "0x5FbDB2315678afecb367f032d93F642f64180aa3"
AGENT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
NOW = 1_900_000_000
TICK = -301_656
SPOT = TICK + 5
USD = 10**6

MANDATE = Mandate(
    version=1,
    expiry=NOW + 30 * 86_400,
    max_trade_quote=20 * USD,
    daily_notional_quote=100 * USD,
    daily_cost_quote=2 * USD,
    max_trades_per_day=10,
    cooldown=600,
    max_asset_bps=6_000,
    min_cash_bps=3_000,
    max_slippage_bps=100,
    max_spot_twap_bps=150,
    max_ref_dev_bps=300,
    max_impact_bps=100,
    daily_loss_bps=500,
    min_trade_prob_bps=5_500,
    stop_loss_bps=500,
    trailing_bps=0,
    max_holding=0,
    take_profit_bps=0,
    exit_slip_bps=100,
    twap_window=1_800,
    heartbeat_timeout=7_200,
    close_on_halt=True,
)


def mandate(**changes: Any) -> Mandate:
    return dataclasses.replace(MANDATE, **changes)


def vault(**changes: Any) -> VaultFacts:
    m = changes.pop("mandate", MANDATE)
    base = VaultFacts(
        chain_id=177,
        vault=VAULT,
        quote_token=USDT,
        mandate=m,
        mandate_hash_on_chain="0x" + mandate_hash(m).hex(),
        paused=False,
        entries_paused=False,
        entries_paused_reason="",
        agent=AGENT,
        agent_expiry=NOW + 30 * 86_400,
        agent_budget_quote=1_000 * USD,
        agent_spent_quote=0,
        day=NOW // 86_400,
        day_notional=0,
        day_cost=0,
        day_trades=0,
        last_trade_at=0,
        day_start_nav=200 * USD,
        hwm_nav=200 * USD,
        loss_day=0,
        ladder_step=0,
        ladder_until=0,
        last_heartbeat=NOW - 60,
        nav=200 * USD,
        quote_balance=200 * USD,
        asset_balance=0,
        position=PositionView(qty=0, cost_quote=0, peak_per_unit=0, opened_at=0, reentry_after=0),
        size_tier_bps=10_000,
    )
    return dataclasses.replace(base, **changes)


def pool(**changes: Any) -> PoolFacts:
    base = PoolFacts(
        config=PoolConfig(
            pool=POOL,
            asset=WHSK,
            asset_is_token0=True,
            fee=3_000,
            enabled=True,
            sell_only=False,
            min_liquidity=10**15,
            asset_code_hash="0x" + "ab" * 32,
        ),
        twap_tick=TICK,
        twap_window=1_800,
        spot_tick=SPOT,
        spot_sqrt=sqrt_price_at_tick(SPOT),
        liquidity=10**20,
        unlocked=True,
        code_unchanged=True,
        token_certified=True,
        ref_tick=TICK + 20,
        ref_fresh=True,
        ref_age_s=5,
    )
    return dataclasses.replace(base, **changes)


def quote_for(p: Proposal, impact_bps: int = 20, spot: int = SPOT, **changes: Any) -> QuoteFacts:
    """A quote priced from ``spot``: the pool fee, then ``impact_bps`` of impact, with the price after the swap moved
    that many ticks against the trade (WHSK is token0: a buy raises the price, a sell lowers it)."""
    out = asset_for_quote(True, spot, p.amount_in) if p.buy else value_at_tick(True, spot, p.amount_in)
    out = out * (1_000_000 - 3_000) // 1_000_000 * (10_000 - impact_bps) // 10_000
    after = spot + impact_bps if p.buy else spot - impact_bps
    base = QuoteFacts(
        amount_out=out,
        impact_bps=impact_bps,
        sqrt_price_after=sqrt_price_at_tick(after),
        age_s=4,
        gas_units=400_000,
        gas_price_wei=10**9,
        gas_cost_quote=3_000,
    )
    return dataclasses.replace(base, **changes)


def proposal(**changes: Any) -> Proposal:
    base = Proposal(pool=POOL, buy=True, amount_in=10 * USD, prob_bps=6_200, edge_bps=150, from_model=False,
                    reason="test")  # fmt: skip
    return dataclasses.replace(base, **changes)


def qty_worth(usdt: int) -> int:
    """The WHSK worth ``usdt`` whole USDT at the test tick."""
    return usdt * USD * 10**18 // value_at_tick(True, TICK, 10**18)


def holding(qty: int = 100 * 10**18) -> dict[str, Any]:
    """A vault holding ``qty`` WHSK bought at the TWAP, with the rest in USDT."""
    value = value_at_tick(True, TICK, qty)
    return {
        "asset_balance": qty,
        "quote_balance": 200 * USD - value,
        "position": PositionView(qty=qty, cost_quote=value, peak_per_unit=0, opened_at=NOW - 3_600, reentry_after=0),
    }


def facts(p: Proposal | None = None, **changes: Any) -> Facts:
    prop = p or proposal()
    v = changes.pop("vault", vault())
    pl = changes.pop("pool", pool())
    base = Facts(
        block_number=30_000_000,
        block_hash="0x" + "12" * 32,
        now=NOW,
        snapshot_age_s=3,
        vault=v,
        pool=pl,
        quote=changes.pop("quote", quote_for(prop)),
        simulation=changes.pop("simulation", Simulation(passed=True, revert=None, vault_min_out=0)),
        breaker=Activation.ACTIVE,
        drawdown=Decimal("0"),
        engine_halted=None,
        protections=(),
        consecutive_rejections=0,
        leash=Leash(baseline_asset_bps=3_000, tilt_bps=1_000, downtrend=False),
        predictions=tuple(Prediction(confidence=0.6, correct=i % 3 != 0) for i in range(30)),
        payoff=Decimal("1.5"),
        owner_approved=None,
    )
    return dataclasses.replace(base, **changes)
