"""The thirteen gates, in the order of ``research/ARCHITECTURE.md`` 5.9: one pure function each.

A gate is handed the proposal and the facts and says how much of the proposal it allows. It never fetches, never
reads the clock (``facts.now`` is the block's time) and never raises on bad data. The shape is t2-sentiment-agent's
(``kernel/guards.py``: exit, refuse the increase, cap, not evaluated, not applicable) and ARGUS's constitution (every
gate computes; the smallest ceiling binds; "skipped is not passed"), fitted to a long-only vault on one pool:

* **Terminal** (ceiling 0 for a buy or a sell): the vault itself would refuse every agent trade (paused, expired,
  stale world price, failed simulation, a pool off its TWAP) or Daruma's engine is halted.
* **Refuse the buy** (ceiling 0 for a buy; a sell passes): every limit on adding risk. A reduction is never blocked by
  a size, budget, frequency, loss or protection limit while the world price is known (PRD P19), which is how the
  vault's own ``_checkSize`` is written.
* **Cap** (a ceiling in the proposal's input units): size limits, the position a sell may not exceed, the leash.
* **Not evaluated**: an input was missing; it refuses the buy, and is reported, so "could not check" never reads as
  "checked and passed".

Every vault rule a gate mirrors is named next to it, so a reader can hold the two side by side
(``contracts/src/libraries/TradeGates.sol``, ``VaultLedger.sol``). Where Daruma's policy is stricter, the stricter
number binds; it is never looser.
"""

from __future__ import annotations

from collections.abc import Callable
from decimal import ROUND_FLOOR, Decimal

from daruma_core.chain.pricing import (
    BPS,
    FEE_UNIT,
    asset_for_quote,
    convert,
    mul_div,
    price_limit,
    trade_floor,
    value_at_tick,
)
from daruma_core.chain.vault import mandate_hash
from daruma_core.hashing import content_hash
from daruma_core.kernel.types import Facts, GateStatus, GateVerdict, Proposal, SimulationStage
from daruma_core.risk.circuit import Activation, BookState, risk_multiplier
from daruma_core.risk.sizing import size

DAY = 86_400
LADDER_CAP_BPS = {0: BPS, 1: 7_500, 2: 5_000, 3: 0}
"""``TradeGates._checkSize``: the per-trade cap at each step of the vault's drawdown ladder."""

Gate = Callable[[Proposal, Facts], GateVerdict]


def _pass(n: int, name: str, reason: str) -> GateVerdict:
    return GateVerdict(n, name, GateStatus.PASSED, None, reason)


def _terminal(n: int, name: str, reason: str) -> GateVerdict:
    return GateVerdict(n, name, GateStatus.FIRED, 0, reason)


def _refuse_buy(n: int, name: str, p: Proposal, reason: str, until: int | None = None) -> GateVerdict:
    if p.buy:
        return GateVerdict(n, name, GateStatus.FIRED, 0, reason, until)
    return GateVerdict(n, name, GateStatus.PASSED, None, f"a reduction is not limited by this: {reason}")


def _not_evaluated(n: int, name: str, p: Proposal, reason: str) -> GateVerdict:
    if p.buy:
        return GateVerdict(n, name, GateStatus.NOT_EVALUATED, 0, f"NOT EVALUATED: {reason}")
    return GateVerdict(n, name, GateStatus.NOT_EVALUATED, None, f"NOT EVALUATED, a reduction still passes: {reason}")


def _cap(n: int, name: str, p: Proposal, ceiling: int, reason: str) -> GateVerdict:
    ceiling = max(0, ceiling)
    status = GateStatus.FIRED if ceiling < p.amount_in else GateStatus.PASSED
    return GateVerdict(n, name, status, ceiling, reason)


# ------------------------------------------------------------------------------------------------ 1. halt


def g1_halt(p: Proposal, f: Facts) -> GateVerdict:
    """Kill switch and halt state: the engine's halt, the vault's pause (``VaultPaused``), the breaker."""
    if f.engine_halted is not None:
        return _terminal(1, "halt", f"the transaction engine is halted: {f.engine_halted}")
    if f.vault.paused:
        return _terminal(1, "halt", "the vault is paused (VaultPaused)")
    if f.breaker is Activation.HALTED:
        return _refuse_buy(1, "halt", p, "the circuit breaker is HALTED")
    return _pass(1, "halt", "not halted")


# ------------------------------------------------------------------------------------------------ 2. mandate


def g2_mandate(p: Proposal, f: Facts) -> GateVerdict:
    """The mandate is the chain's, unexpired, and the agent is this vault's, unexpired; the stated probability meets
    the mandate's minimum (``MandateExpired``, ``AgentExpired``, ``NotAgent``, ``ProbabilityTooLow``)."""
    v = f.vault
    m = v.mandate
    computed = "0x" + mandate_hash(m).hex()
    if computed != v.mandate_hash_on_chain.lower():
        return _terminal(2, "mandate", f"the mandate read ({computed}) is not the one in force on chain")
    if f.now > m.expiry:
        return _terminal(2, "mandate", f"the mandate expired at {m.expiry} (MandateExpired)")
    if int(v.agent, 16) == 0:
        return _terminal(2, "mandate", "the vault has no agent (NotAgent)")
    if f.now > v.agent_expiry:
        return _terminal(2, "mandate", f"the agent's term ended at {v.agent_expiry} (AgentExpired)")
    if p.prob_bps < m.min_trade_prob_bps:
        return _terminal(2, "mandate", f"stated {p.prob_bps} bps is below the mandate's {m.min_trade_prob_bps}")
    return _pass(2, "mandate", f"mandate version {m.version} in force until {m.expiry}")


# ------------------------------------------------------------------------------------------------ 3. freshness


def g3_freshness(p: Proposal, f: Facts) -> GateVerdict:
    """Snapshot, quote, world price and heartbeat are fresh; the TWAP is the mandate's window (``ReferenceStale``,
    ``TwapUnavailable``)."""
    pol = f.policy
    m = f.vault.mandate
    if not f.pool.ref_fresh:
        return _terminal(3, "freshness", "the world reference is stale on chain (ReferenceStale)")
    if f.pool.twap_tick is None:
        return _terminal(3, "freshness", f"the pool has no {m.twap_window}-second TWAP (TwapUnavailable)")
    if f.pool.twap_window != m.twap_window:
        return _not_evaluated(3, "freshness", p, f"TWAP over {f.pool.twap_window} s, the mandate's is {m.twap_window}")
    if f.snapshot_age_s > pol.max_snapshot_age_s:
        return _not_evaluated(3, "freshness", p, f"snapshot {f.snapshot_age_s} s old, at most {pol.max_snapshot_age_s}")
    if f.quote is None:
        return _not_evaluated(3, "freshness", p, "no quote")
    if f.quote.age_s > pol.max_quote_age_s:
        return _not_evaluated(3, "freshness", p, f"quote {f.quote.age_s} s old, at most {pol.max_quote_age_s}")
    if f.pool.ref_age_s > pol.max_reference_age_s:
        return _refuse_buy(
            3, "freshness", p, f"world price {f.pool.ref_age_s} s old, at most {pol.max_reference_age_s}"
        )
    if m.heartbeat_timeout != 0 and f.vault.last_heartbeat != 0:
        silent = f.now - f.vault.last_heartbeat
        # a buy made with half the dead-man time gone could be closed out by a stranger soon after: heartbeat first
        if silent * 2 > m.heartbeat_timeout:
            return _refuse_buy(3, "freshness", p, f"no heartbeat for {silent} s of the {m.heartbeat_timeout} s allowed")
    return _pass(3, "freshness", "snapshot, quote, world price and heartbeat fresh")


# ------------------------------------------------------------------------------------------------ 4. listing


def g4_listing(p: Proposal, f: Facts) -> GateVerdict:
    """The pool is listed and enabled, its code and the router's unchanged, unlocked and deep enough; the asset is
    certified and not sell-only (``PoolNotAllowed``, ``RouterChanged``, ``TokenChanged``, ``PoolLocked``,
    ``LiquidityTooLow``, ``SellOnly``, ``ReentryBlocked``)."""
    c = f.pool.config
    if p.pool.lower() != c.pool.lower():
        return _terminal(4, "listing", "the facts are for another pool")
    if int(c.asset, 16) == 0 or not c.enabled:
        return _terminal(4, "listing", "the pool is not listed (PoolNotAllowed)")
    if not f.pool.code_unchanged:
        return _terminal(4, "listing", "the router's or the asset's code changed since listing")
    if not f.pool.unlocked:
        return _terminal(4, "listing", "the pool is locked mid-swap (PoolLocked)")
    if f.pool.liquidity < c.min_liquidity:
        return _terminal(4, "listing", f"liquidity {f.pool.liquidity} below the listed {c.min_liquidity}")
    if c.sell_only:
        return _refuse_buy(4, "listing", p, "the pool is sell-only")
    if not f.pool.token_certified:
        return _refuse_buy(4, "listing", p, "the asset has no token safety certificate")
    if f.now < f.vault.position.reentry_after:
        return _refuse_buy(4, "listing", p, "re-entry is blocked after a stop", f.vault.position.reentry_after)
    return _pass(4, "listing", "listed, unchanged, unlocked, deep enough, certified")


# ------------------------------------------------------------------------------------------------ 5. simulation


def g5_simulation(p: Proposal, f: Facts) -> GateVerdict:
    """The trade simulated at the facts' block (PRD P7): through the quoter before its decision is committed, and
    through the vault's own ``checkTrade`` before the swap is approved (``approval.approve_swap`` requires that)."""
    s = f.simulation
    if s is None:
        return _not_evaluated(5, "simulation", p, "the trade was not simulated")
    if not s.passed:
        who = "the vault" if s.stage is SimulationStage.VAULT else "the quoter"
        return _terminal(5, "simulation", f"{who} refuses it: {s.revert}")
    if f.quote is not None and f.quote.amount_out < s.vault_min_out:
        return _terminal(5, "simulation", f"quoted {f.quote.amount_out}, the vault's floor is {s.vault_min_out}")
    if s.stage is SimulationStage.VAULT:
        return _pass(5, "simulation", "the vault's checkTrade passes at the block")
    return _pass(
        5, "simulation", "the swap simulates through the quoter; checkTrade runs once the decision is revealed"
    )


# ------------------------------------------------------------------------------------------------ 6. size


def per_trade_cap(f: Facts) -> int:
    """``TradeGates._checkSize``: the mandate's largest trade, scaled by the calibration tier and the ladder."""
    m = f.vault.mandate
    cap = mul_div(m.max_trade_quote, f.vault.size_tier_bps, BPS)
    return cap * LADDER_CAP_BPS.get(f.vault.ladder_step, 0) // BPS


def bought_at_most(f: Facts, amount_in: int) -> int:
    """More asset than a buy of ``amount_in`` can return: the spot price with the pool's fee and no impact. A swap of
    exact input only moves the price against the buyer, so the real output is never above this."""
    c = f.pool.config
    gross = convert(amount_in, f.pool.spot_sqrt, not c.asset_is_token0)
    return gross * (FEE_UNIT - c.fee) // FEE_UNIT


def post_buy_holds(f: Facts, amount_in: int) -> bool:
    """``VaultLedger._postBuy`` after a buy of ``amount_in``: the asset's weight at the TWAP within the mandate, and
    the cash share above its floor, both over the vault's value after the trade. The asset bought is taken at its upper
    bound, which makes both shares no better than the vault will find them."""
    v = f.vault
    m = v.mandate
    twap = f.pool.twap_tick
    if twap is None or amount_in > v.quote_balance:
        return False
    a0 = f.pool.config.asset_is_token0
    held_value = value_at_tick(a0, twap, v.asset_balance)
    other = max(0, v.nav - v.quote_balance - held_value)
    asset_after = value_at_tick(a0, twap, v.asset_balance + bought_at_most(f, amount_in))
    cash_after = v.quote_balance - amount_in
    nav_after = cash_after + asset_after + other
    if nav_after == 0:
        return False
    return (
        mul_div(asset_after, BPS, nav_after) <= m.max_asset_bps
        and mul_div(cash_after, BPS, nav_after) >= m.min_cash_bps
    )


def post_buy_ceiling(f: Facts, amount_in: int) -> int:
    """The largest buy up to ``amount_in`` that passes ``post_buy_holds``: both shares move one way as the buy grows."""
    if post_buy_holds(f, amount_in):
        return amount_in
    low, high = 0, amount_in
    while high - low > 1:
        mid = (low + high) // 2
        if post_buy_holds(f, mid):
            low = mid
        else:
            high = mid
    return low


def g6_size(p: Proposal, f: Facts) -> GateVerdict:
    """Per-trade cap with the calibration tier and the ladder, the day's notional, the agent's budget and the holding
    limits after the buy (``TradeTooLarge``, ``DailyNotional``, ``AgentBudget``, ``AssetCap``, ``CashFloor``); a sell
    is capped at the position (``ExceedsPosition``)."""
    v = f.vault
    m = v.mandate
    if not p.buy:
        return _cap(6, "size", p, v.position.qty, f"a sell may spend at most the position, {v.position.qty}")
    same_day = f.now // DAY == v.day
    today = v.day_notional if same_day else 0
    if v.nav == 0:
        return _not_evaluated(6, "size", p, "the vault's value is zero or unknown")
    if f.pool.twap_tick is None:
        return _not_evaluated(6, "size", p, "no TWAP to value the asset")
    limits = {
        "per-trade cap": per_trade_cap(f),
        "daily notional": m.daily_notional_quote - today,
        "agent budget": v.agent_budget_quote - v.agent_spent_quote,
        "asset weight and cash floor after the buy": post_buy_ceiling(f, p.amount_in),
    }
    name, ceiling = min(limits.items(), key=lambda kv: kv[1])
    others = ", ".join(f"{k} {max(0, c)}" for k, c in limits.items() if k != name)
    return _cap(6, "size", p, ceiling, f"{name} allows {max(0, ceiling)} (also: {others})")


# ------------------------------------------------------------------------------------------------ 7. prices


def floor_room(p: Proposal, f: Facts) -> int | None:
    """The size that clears both of the vault's price floors (TWAP and world price, ``tradeFloor``), or None when the
    offset from a floor's price leaves no room for any impact at all."""
    m = f.vault.mandate
    pool = f.pool
    q = f.quote
    assert q is not None and pool.twap_tick is not None
    a0 = pool.config.asset_is_token0
    bands = [(pool.twap_tick, m.max_slippage_bps)]
    if pool.ref_fresh:
        bands.append((pool.ref_tick, m.max_ref_dev_bps))
    fraction: tuple[int, int] | None = None
    for tick, band in bands:
        expected = asset_for_quote(a0, tick, p.amount_in) if p.buy else value_at_tick(a0, tick, p.amount_in)
        base = expected * (FEE_UNIT - pool.config.fee) // FEE_UNIT
        if base == 0:
            return None
        loss = max(0, (base - q.amount_out) * BPS // base)
        if loss <= band:
            continue
        offset = loss - q.impact_bps
        allowed = band - offset
        if allowed <= 0 or q.impact_bps == 0:
            return None
        if fraction is None or allowed * fraction[1] < fraction[0] * q.impact_bps:
            fraction = (allowed, q.impact_bps)
    if fraction is None:
        return p.amount_in
    return p.amount_in * fraction[0] * 9 // (fraction[1] * 10)


def g7_prices(p: Proposal, f: Facts) -> GateVerdict:
    """Spot near the TWAP (``SpotOffTwap``) and the quote above the vault's floor (``BelowMinimum``), on both sides;
    the move within the vault's price limit, which is anchored at the TWAP (``priceLimit``: a trade that reaches it
    fills partly and the vault reverts), on both sides; and, for buys, spot near the world price
    (``SpotOffReference``), impact within the mandate measured from spot, and the day's cost bound (``DailyCost``)
    at the worst fill the vault accepts. Every limit is computed; the strictest binds."""
    m = f.vault.mandate
    pool = f.pool
    q = f.quote
    if pool.twap_tick is None or q is None:
        return _not_evaluated(7, "prices", p, "no TWAP or no quote")
    a0 = pool.config.asset_is_token0
    dev = pool.spot_tick - pool.twap_tick
    if abs(dev) > m.max_spot_twap_bps:
        return _terminal(7, "prices", f"spot is {dev} ticks from the TWAP, at most {m.max_spot_twap_bps} (SpotOffTwap)")
    floor = trade_floor(
        asset_is_token0=a0,
        fee=pool.config.fee,
        buy=p.buy,
        amount_in=p.amount_in,
        agent_min_out=0,
        twap_tick=pool.twap_tick,
        max_slippage_bps=m.max_slippage_bps,
        ref_fresh=pool.ref_fresh,
        ref_tick=pool.ref_tick,
        max_ref_dev_bps=m.max_ref_dev_bps,
    )
    limits: list[tuple[int, str]] = []
    if q.amount_out < floor:
        # below the vault's floor at this size (BelowMinimum). The loss against each floor's price is impact, which
        # shrinks with the size, plus the pool's offset from that price, which does not: the largest size whose
        # impact fits in what the offset leaves of the band is allowed, and none when the offset alone exceeds it
        room = floor_room(p, f)
        if room is None:
            return _terminal(7, "prices", f"quoted {q.amount_out}, below the vault's floor {floor} at any size")
        limits.append((room, f"quoted {q.amount_out} is below the vault's floor {floor}; scaled (BelowMinimum)"))
    limit = price_limit(a0, p.buy, pool.twap_tick, m.max_impact_bps)
    down = (not a0) if p.buy else a0
    spot, after = pool.spot_sqrt, q.sqrt_price_after
    if (after < limit) if down else (after > limit):
        room = spot - limit if down else limit - spot
        if room <= 0:
            return _terminal(7, "prices", "spot is already at the vault's price limit: no trade can fill (PartialFill)")
        moved = abs(after - spot)
        # the move grows about in proportion to the size at these depths; nine tenths leaves a margin
        limits.append((p.amount_in * room * 9 // (moved * 10), "the move would pass the vault's price limit; scaled"))
    if p.buy:
        ref_dev = pool.spot_tick - pool.ref_tick
        if abs(ref_dev) > m.max_ref_dev_bps:
            limits.append((0, f"spot is {ref_dev} ticks from the world price (SpotOffReference)"))
        if q.impact_bps > m.max_impact_bps:
            scaled = p.amount_in * m.max_impact_bps * 9 // (q.impact_bps * 10)
            limits.append((scaled, f"impact {q.impact_bps} bps above the mandate's {m.max_impact_bps}; scaled"))
        # the cost the vault books (VaultLedger._cost) at the worst fill it accepts: the larger of the vault's floor
        # and the agent's, valued at the lower of the TWAP and the world price
        worst = max(floor, mul_div(q.amount_out, BPS - m.max_slippage_bps, BPS))
        received = value_at_tick(a0, pool.twap_tick, worst)
        if pool.ref_fresh:
            received = min(received, value_at_tick(a0, pool.ref_tick, worst))
        cost = max(0, p.amount_in - received)
        v = f.vault
        spent = v.day_cost if f.now // DAY == v.day else 0
        if spent + cost > m.daily_cost_quote:
            limits.append((0, f"the day's cost could reach {spent + cost}, at most {m.daily_cost_quote} (DailyCost)"))
    if not limits:
        return _pass(7, "prices", f"within the price limit; impact {q.impact_bps} bps; spot near the TWAP")
    ceiling, why = min(limits)
    if ceiling == 0 and not p.buy:
        return _terminal(7, "prices", why)
    if ceiling == 0:
        return _refuse_buy(7, "prices", p, why)
    return _cap(7, "prices", p, ceiling, why)


# ------------------------------------------------------------------------------------------------ 8. frequency


def g8_frequency(p: Proposal, f: Facts) -> GateVerdict:
    """Trades a day (the stricter of the mandate and the policy) and the cooldown (``TooManyTrades``, ``Cooldown``)."""
    v = f.vault
    m = v.mandate
    trades = v.day_trades if f.now // DAY == v.day else 0
    allowed = min(m.max_trades_per_day, f.policy.max_trades_per_day)
    if trades >= allowed:
        return _refuse_buy(8, "frequency", p, f"{trades} buys today, at most {allowed}", (f.now // DAY + 1) * DAY)
    ready = v.last_trade_at + m.cooldown
    if v.last_trade_at != 0 and f.now < ready:
        return _refuse_buy(8, "frequency", p, f"cooling down until {ready}", ready)
    return _pass(8, "frequency", f"{trades} of {allowed} buys today; no cooldown")


# ------------------------------------------------------------------------------------------------ 9. losses


def drawdown_multiplier(f: Facts) -> Decimal:
    """The stricter of the vault's ladder step and ARGUS's de-risking ladder on the off-chain drawdown."""
    one = Decimal(1)
    argus = risk_multiplier(BookState(equity=one - f.drawdown, peak_equity=one, session_open_equity=one))
    vault = Decimal(LADDER_CAP_BPS.get(f.vault.ladder_step, 0)) / BPS
    return min(argus, vault)


def g9_losses(p: Proposal, f: Facts) -> GateVerdict:
    """Daily loss (``EntriesArePaused("DailyLoss")``) and the drawdown ladder (``"Drawdown"``), checked on the live
    value too, before the vault latches."""
    v = f.vault
    m = v.mandate
    if v.loss_day == v.day and f.now // DAY == v.day:
        return _refuse_buy(9, "losses", p, "the day's loss limit was reached", (v.day + 1) * DAY)
    if v.ladder_step >= 3:
        return _refuse_buy(9, "losses", p, "the drawdown ladder is at its top step")
    # the opening value is the vault's day's: on a day it has not rolled yet, its swap rolls it and opens at today's
    if f.now // DAY == v.day and v.day_start_nav != 0 and v.nav < mul_div(v.day_start_nav, BPS - m.daily_loss_bps, BPS):
        return _refuse_buy(9, "losses", p, f"value {v.nav} is {m.daily_loss_bps} bps below the day's opening value")
    mult = drawdown_multiplier(f)
    if mult == 0:
        return _refuse_buy(9, "losses", p, f"drawdown {f.drawdown} has reached the halt step")
    if not p.buy:
        return _pass(9, "losses", "a reduction")
    # the mandate's cap at the calibration tier, times the stricter ladder (the vault's step is inside the multiplier)
    tiered = mul_div(m.max_trade_quote, v.size_tier_bps, BPS)
    ceiling = int((Decimal(tiered) * mult).to_integral_value(rounding=ROUND_FLOOR))
    return _cap(9, "losses", p, ceiling, f"drawdown {f.drawdown}, ladder step {v.ladder_step}: x{mult} of the cap")


# ------------------------------------------------------------------------------------------------ 10. protections


def g10_protections(p: Proposal, f: Facts) -> GateVerdict:
    """The breaker's reduce-only state, protections in force with their reason and end, a run of rejections, and the
    vault's own entry pause (``EntriesArePaused``)."""
    if f.vault.entries_paused:
        return _refuse_buy(10, "protections", p, f"entries are paused on chain: {f.vault.entries_paused_reason}")
    if f.breaker is Activation.REDUCE_ONLY:
        return _refuse_buy(10, "protections", p, "the circuit breaker is REDUCE_ONLY")
    asset = f.pool.config.asset.lower()
    active = [x for x in f.protections if x.until > f.now and (x.asset is None or x.asset.lower() == asset)]
    if active:
        first = min(active, key=lambda x: x.until)
        return _refuse_buy(10, "protections", p, f"{first.name}: {first.reason}", first.until)
    limit = f.policy.max_consecutive_rejections
    if f.consecutive_rejections >= limit:
        return _refuse_buy(10, "protections", p, f"{f.consecutive_rejections} rejections in a row, at most {limit}")
    return _pass(10, "protections", "none in force")


# ------------------------------------------------------------------------------------------------ 11. leash and size


def g11_leash(p: Proposal, f: Facts) -> GateVerdict:
    """The model may add only a bounded tilt above the rules baseline, halved in a downtrend (PRD P19), and no more
    than calibration-gated sizing allows (ARGUS ``risk/sizing.py``); the rules baseline itself is sized the same."""
    if not p.buy:
        return _pass(11, "leash", "a reduction is always allowed")
    v = f.vault
    twap = f.pool.twap_tick
    if v.nav == 0 or twap is None:
        return _not_evaluated(11, "leash", p, "no value or no TWAP")
    lead = f.leash
    tilt = lead.tilt_bps // 2 if lead.downtrend else lead.tilt_bps
    target_bps = lead.baseline_asset_bps + (tilt if p.from_model else 0)
    held = value_at_tick(f.pool.config.asset_is_token0, twap, v.asset_balance)
    room = mul_div(target_bps, v.nav, BPS) - held
    sizing = size(
        win_probability=p.prob_bps / BPS,
        payoff=f.payoff,
        predictions=list(f.predictions),
        risk_multiplier=drawdown_multiplier(f),
    )
    by_kelly = int((Decimal(v.nav) * sizing.fraction).to_integral_value(rounding=ROUND_FLOOR))
    ceiling = min(room, by_kelly)
    who = "model tilt" if p.from_model else "rules baseline"
    why = f"{who} to {target_bps} bps allows {max(0, room)}; sizing ({sizing.basis}) allows {by_kelly}"
    return _cap(11, "leash", p, ceiling, why)


# ------------------------------------------------------------------------------------------------ 12. edge


def g12_edge(p: Proposal, f: Facts) -> GateVerdict:
    """The edge after both pool fees and gas is positive, and gas is a small share of the trade (PRD P16, Q8)."""
    if not p.buy:
        return _pass(12, "edge", "a reduction needs no edge")
    if f.quote is None:
        return _not_evaluated(12, "edge", p, "no quote to cost gas against")
    if f.quote.gas_cost_quote is None:
        return _not_evaluated(12, "edge", p, "gas could not be valued: the pool that prices HSK has no TWAP")
    fee_bps = f.pool.config.fee * BPS // FEE_UNIT
    gas_bps = (f.quote.gas_cost_quote * BPS + p.amount_in - 1) // p.amount_in
    if gas_bps > f.policy.gas_share_max_bps:
        return _refuse_buy(12, "edge", p, f"gas is {gas_bps} bps of the trade, at most {f.policy.gas_share_max_bps}")
    net = p.edge_bps - fee_bps - gas_bps
    if net <= 0:
        return _refuse_buy(
            12, "edge", p, f"edge {p.edge_bps} bps less the exit fee {fee_bps} and gas {gas_bps} is {net}"
        )
    return _pass(12, "edge", f"edge after costs {net} bps")


# ------------------------------------------------------------------------------------------------ 13. owner


def g13_owner(p: Proposal, f: Facts) -> GateVerdict:
    """Buys above the policy's threshold need the owner's approval of these exact terms."""
    limit = f.policy.owner_approval_above_quote
    if not p.buy or limit == 0 or p.amount_in <= limit:
        return _pass(13, "owner", "within what the agent may do alone")
    terms = content_hash(p)
    if f.owner_approved == terms:
        return _pass(13, "owner", "the owner approved these exact terms")
    return _cap(13, "owner", p, limit, f"above {limit} needs the owner's approval of terms {terms}")


GATES: tuple[Gate, ...] = (
    g1_halt,
    g2_mandate,
    g3_freshness,
    g4_listing,
    g5_simulation,
    g6_size,
    g7_prices,
    g8_frequency,
    g9_losses,
    g10_protections,
    g11_leash,
    g12_edge,
    g13_owner,
)
