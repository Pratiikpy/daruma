"""Turnover control as runtime machinery. The throttle IS the fee-control mechanism.

WHY THIS IS THE MOST IMPORTANT MODULE IN THE PACKAGE
-----------------------------------------------------
At a 0.12% round-trip taker cost against a short-horizon edge near zero, **a throttle
is a fee-control mechanism wearing a risk-control costume**.  It forbids in code
exactly the trade the arithmetic says is unwinnable, and it does so at runtime -
before execution - rather than as a parameter a strategy can quietly widen.

Three independent lines of argument all land on "trade less", and they are worth
keeping distinct because they fail differently:

1. **Fee arithmetic.**  0.12% round trip against an edge that is smaller than that.
2. **Carver's 0.13 SR speed limit.**  At a 12 bps round trip it permits 54 / 87 / 130
   round trips per year at 50 / 80 / 120% annual vol - and that is *before* funding,
   which as a holding cost consumes 41-68% of the same budget.  Adding it cuts the
   allowance to roughly **32 round trips per year** at 50% vol.
3. **Harris, and this one applies at zero fees.**  "Uninformed traders lose to
   well-informed traders **whether they submit limit orders or market orders**.
   Uninformed traders lose simply because they trade.  If you are an uninformed trader
   and do not want to lose, you should minimize your trading."

WHERE THE CONSTANTS COME FROM, AND WHAT THEY ARE WORTH
-------------------------------------------------------
The shape of :class:`TurnoverThrottle` - per-cycle and per-hour open caps, a minimum
hold, a noise-band block on flat closes, a per-symbol re-entry cooldown, and explicit
bypasses for genuine risk exits - is a common pattern in live trading throttles.  The
numeric constants are **priors, not results**: they are round numbers that were never
tuned here, and nothing in this repository justifies them.  Evidence for the *shape*
is not evidence for the *values*.

So: take the mechanism, keep the constants as a starting point, and **never tune them
on a backtest of the same data they will be judged on** - a discovery made on a panel
cannot be proven on that panel.

THE NO-TRADE BAND IS NOT A PARAMETER
-------------------------------------
:class:`NoTradeBand` derives the band from the cost, so it cannot be tuned into
profitability.  If rebalancing a position by ``dw`` costs ``c`` bps and the expected
benefit of the rebalance is ``k * dw``, the trade is worth doing only when
``dw > c / k``.  Everything narrower is a fee transfer.
"""

from __future__ import annotations

import enum
import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field

from .cost_model import RoundTripCostModel
from .funding import carver_speed_limit_round_trips

__all__ = [
    "Action",
    "NoTradeBand",
    "OrderIntent",
    "RebalanceScheduler",
    "ThrottleConfig",
    "ThrottleDecision",
    "TurnoverBudget",
    "TurnoverThrottle",
    "min_notional_gate",
    "net_positions",
]


class Action(enum.Enum):
    OPEN_LONG = "open_long"
    OPEN_SHORT = "open_short"
    CLOSE_LONG = "close_long"
    CLOSE_SHORT = "close_short"
    INCREASE = "increase"
    REDUCE = "reduce"

    @property
    def is_open(self) -> bool:
        return self in (Action.OPEN_LONG, Action.OPEN_SHORT, Action.INCREASE)

    @property
    def is_close(self) -> bool:
        return self in (Action.CLOSE_LONG, Action.CLOSE_SHORT, Action.REDUCE)


@dataclass(frozen=True)
class ThrottleConfig:
    """Turnover clamps, in **leverage-independent price terms**.

    Price terms, not margin terms, is the load-bearing detail: the margin-based
    unrealised-P&L percentage has to be converted into the underlying price move before
    it is compared to any threshold, because a "-3%" stop means something completely
    different at 1x and at 20x.  Every threshold here is a price move.
    """

    max_opens_per_cycle: int = 2
    max_opens_per_hour: int = 3
    min_hold_s: float = 90 * 60  # 90 minutes
    noise_close_hold_s: float = 3 * 3600  # 3 hours
    reentry_cooldown_s: float = 4 * 3600  # 4 hours
    #: Below this price P&L a close is a genuine risk exit and bypasses the min hold.
    stop_loss_bypass_pct: float = -3.0
    #: Above this price P&L a close is a genuine take-profit and bypasses the min hold.
    take_profit_bypass_pct: float = 8.0
    #: A flat close inside this band is noise and is blocked until noise_close_hold_s.
    noise_band_low_pct: float = -2.0
    noise_band_high_pct: float = 3.0
    #: One position per symbol. Opening the other side while one is open is a hedge
    #: nobody asked for and two sets of fees.
    one_position_per_symbol: bool = True

    def __post_init__(self) -> None:
        if self.noise_band_low_pct >= self.noise_band_high_pct:
            raise ValueError("noise band low must be < high")
        if self.stop_loss_bypass_pct >= self.noise_band_low_pct:
            raise ValueError(
                "stop_loss_bypass must be below the noise band, or a risk exit is "
                "indistinguishable from a noise close and will be blocked"
            )
        if self.take_profit_bypass_pct <= self.noise_band_high_pct:
            raise ValueError("take_profit_bypass must be above the noise band")
        if self.min_hold_s > self.noise_close_hold_s:
            raise ValueError("min_hold must not exceed noise_close_hold")


@dataclass(frozen=True)
class ThrottleDecision:
    """Allowed or blocked, with the reason recorded. Every denial gets an audit row.

    Writing an audit row on **every** denial is the practice worth following: a
    throttle whose refusals are invisible is a throttle nobody can debug and everybody
    eventually disables.
    """

    allowed: bool
    rule: str
    reason: str
    retry_after_s: float | None = None

    def __bool__(self) -> bool:
        return self.allowed

    def __str__(self) -> str:
        head = "ALLOW" if self.allowed else "BLOCK"
        tail = f" (retry in {self.retry_after_s:.0f}s)" if self.retry_after_s else ""
        return f"[{head}:{self.rule}] {self.reason}{tail}"


@dataclass(frozen=True)
class OrderIntent:
    """A proposed trade, before anything is sent anywhere."""

    symbol: str
    action: Action
    ts: float
    expected_edge_bps: float = 0.0
    participation: float = 0.0
    holding_days: float = 0.0
    notional: float = 0.0
    price_pnl_pct: float = 0.0  # for closes: current price move, leverage-independent
    position_opened_ts: float | None = None


@dataclass
class TurnoverThrottle:
    """Runtime gate, evaluated **before** execution. The constants are priors.

    State is kept internally (recent opens, recent closes, open positions) so that the
    throttle works identically in a backtest loop and in a live loop.  Nothing here
    reads the future.
    """

    config: ThrottleConfig = field(default_factory=ThrottleConfig)
    cost_model: RoundTripCostModel | None = None
    #: Minimum margin, in bps, by which expected edge must exceed modelled cost.
    #: Zero is not the right default: at exactly break-even the trade is a coin flip
    #: whose variance we pay for.
    edge_margin_bps: float = 5.0

    _opens: list[tuple[float, str]] = field(default_factory=list, init=False)
    _closes: dict[str, float] = field(default_factory=dict, init=False)
    _positions: dict[str, tuple[str, float]] = field(default_factory=dict, init=False)
    _opens_this_cycle: int = field(default=0, init=False)
    _audit: list[ThrottleDecision] = field(default_factory=list, init=False)

    # ------------------------------------------------------------------
    # cycle management
    # ------------------------------------------------------------------

    def begin_cycle(self) -> None:
        """Reset the per-cycle open counter. Call once per decision cycle."""
        self._opens_this_cycle = 0

    def record_open(self, symbol: str, side: str, ts: float) -> None:
        self._opens.append((ts, symbol))
        self._positions[symbol] = (side, ts)
        self._opens_this_cycle += 1

    def record_close(self, symbol: str, ts: float) -> None:
        self._closes[symbol] = ts
        self._positions.pop(symbol, None)

    @property
    def audit_log(self) -> Sequence[ThrottleDecision]:
        return tuple(self._audit)

    # ------------------------------------------------------------------
    # the gate
    # ------------------------------------------------------------------

    def check(self, intent: OrderIntent) -> ThrottleDecision:
        d = self._check(intent)
        self._audit.append(d)
        return d

    def _check(self, intent: OrderIntent) -> ThrottleDecision:
        if intent.action.is_open:
            return self._check_open(intent)
        if intent.action.is_close:
            return self._check_close(intent)
        return ThrottleDecision(True, "noop", "action is neither an open nor a close")

    def _check_open(self, intent: OrderIntent) -> ThrottleDecision:
        cfg = self.config

        # 1. Net-edge gate first: the cheapest and most decisive test.
        if self.cost_model is not None:
            net = self.cost_model.net_edge_bps(
                intent.expected_edge_bps,
                participation=intent.participation,
                holding_days=intent.holding_days,
            )
            if net < self.edge_margin_bps:
                need = self.cost_model.break_even_edge_bps(
                    participation=intent.participation, holding_days=intent.holding_days
                )
                return ThrottleDecision(
                    False,
                    "net_edge",
                    (
                        f"expected edge {intent.expected_edge_bps:.2f} bps against modelled cost "
                        f"{need:.2f} bps leaves {net:+.2f} bps, below the {self.edge_margin_bps:.2f} bps "
                        "margin. A trade whose edge does not clear its modelled cost is a fee "
                        "transfer."
                    ),
                )

        # 2. Per-cycle cap.
        if self._opens_this_cycle >= cfg.max_opens_per_cycle:
            return ThrottleDecision(
                False,
                "max_opens_per_cycle",
                f"{self._opens_this_cycle} opens already queued this cycle; max is {cfg.max_opens_per_cycle}",
            )

        # 3. One position per symbol.
        if cfg.one_position_per_symbol and intent.symbol in self._positions:
            side, _ = self._positions[intent.symbol]
            return ThrottleDecision(
                False,
                "one_position_per_symbol",
                f"{intent.symbol} already has an open {side} position; manage or close it before opening another side",
            )

        # 4. Per-hour cap.
        cutoff = intent.ts - 3600.0
        recent = sum(1 for ts, _ in self._opens if ts >= cutoff)
        if recent >= cfg.max_opens_per_hour:
            oldest = min((ts for ts, _ in self._opens if ts >= cutoff), default=intent.ts)
            return ThrottleDecision(
                False,
                "max_opens_per_hour",
                f"{recent} opens in the last hour; max is {cfg.max_opens_per_hour}",
                retry_after_s=max(0.0, oldest + 3600.0 - intent.ts),
            )

        # 5. Per-symbol re-entry cooldown. Re-entering a just-closed symbol is the
        #    cheapest way to double your fee bill on one opinion.
        last_close = self._closes.get(intent.symbol)
        if last_close is not None:
            age = intent.ts - last_close
            if age < cfg.reentry_cooldown_s:
                return ThrottleDecision(
                    False,
                    "reentry_cooldown",
                    f"{intent.symbol} was closed {age / 60:.0f} min ago; cooldown is "
                    f"{cfg.reentry_cooldown_s / 3600:.1f} h",
                    retry_after_s=cfg.reentry_cooldown_s - age,
                )

        return ThrottleDecision(True, "open", "no clamp binds")

    def _check_close(self, intent: OrderIntent) -> ThrottleDecision:
        cfg = self.config
        opened = intent.position_opened_ts
        if opened is None:
            pos = self._positions.get(intent.symbol)
            opened = pos[1] if pos else None
        if opened is None:
            return ThrottleDecision(True, "close", "no known entry time; not blocking an exit we cannot age")

        held = max(0.0, intent.ts - opened)
        pnl = intent.price_pnl_pct

        if held >= cfg.min_hold_s:
            # Past the minimum hold. Still block a *flat* close inside the noise band
            # until the longer noise-close hold: closing at -1% and reopening later is
            # two round trips paid for a price move smaller than the fee.
            if held < cfg.noise_close_hold_s and cfg.noise_band_low_pct < pnl < cfg.noise_band_high_pct:
                return ThrottleDecision(
                    False,
                    "noise_band",
                    (
                        f"{intent.symbol} held {held / 3600:.1f} h at price P&L {pnl:+.2f}%, "
                        f"inside the noise band [{cfg.noise_band_low_pct:+.1f}%, "
                        f"{cfg.noise_band_high_pct:+.1f}%]. Closing here pays a full round trip "
                        "for a move the fee already ate."
                    ),
                    retry_after_s=cfg.noise_close_hold_s - held,
                )
            return ThrottleDecision(True, "close", "past minimum hold, outside the noise band")

        # Inside the minimum hold: only genuine risk exits and unusually strong
        # take-profits get through. This is the clamp that must never block a stop.
        if pnl <= cfg.stop_loss_bypass_pct:
            return ThrottleDecision(
                True, "stop_bypass", f"price P&L {pnl:+.2f}% <= {cfg.stop_loss_bypass_pct:+.1f}%: risk exit"
            )
        if pnl >= cfg.take_profit_bypass_pct:
            return ThrottleDecision(
                True,
                "take_profit_bypass",
                f"price P&L {pnl:+.2f}% >= {cfg.take_profit_bypass_pct:+.1f}%: strong take-profit",
            )
        return ThrottleDecision(
            False,
            "min_hold",
            (
                f"{intent.symbol} held only {held / 60:.0f} min at price P&L {pnl:+.2f}%; minimum "
                f"hold is {cfg.min_hold_s / 60:.0f} min unless price loss <= "
                f"{cfg.stop_loss_bypass_pct:+.1f}% or profit >= {cfg.take_profit_bypass_pct:+.1f}%"
            ),
            retry_after_s=cfg.min_hold_s - held,
        )


# ----------------------------------------------------------------------
# No-trade band
# ----------------------------------------------------------------------


@dataclass(frozen=True)
class NoTradeBand:
    """The width of the band around a target inside which we do not trade.

    Derived, not tuned.  A rebalance of size ``dw`` (fraction of the book) costs
    ``dw * round_trip_bps`` and buys back ``benefit_per_unit_bps * dw`` of expected
    improvement... which means the two are both linear in ``dw`` and the decision does
    not depend on ``dw`` at all: either the trade is always worth it or never.

    That degenerate answer is why a real band uses the **quadratic** benefit of being
    closer to target - the standard result: for a mean-variance objective the loss from
    being ``dw`` away from optimal is ``0.5 * lambda * sigma^2 * dw^2``, so the band is

        dw* = sqrt(2 * cost / (lambda * sigma^2))

    i.e. the band widens as the **square root** of cost.  At 12 bps round trip, 50%
    annual vol and a risk-aversion consistent with full investment, the band is several
    percent of the book - which is the arithmetic reason a daily rebalance of a
    slow-moving target is unaffordable.
    """

    round_trip_bps: float
    annual_vol_pct: float
    risk_aversion: float = 1.0

    @property
    def half_width(self) -> float:
        """Half-width as a fraction of the book. Trades smaller than this are refused."""
        if self.annual_vol_pct <= 0:
            raise ValueError("annual_vol_pct must be > 0")
        cost = self.round_trip_bps / 1e4
        var = (self.annual_vol_pct / 100.0) ** 2
        return math.sqrt(2.0 * cost / (self.risk_aversion * var))

    def should_trade(self, current_weight: float, target_weight: float) -> tuple[bool, str]:
        dw = abs(target_weight - current_weight)
        hw = self.half_width
        if dw <= hw:
            return False, (
                f"|dw| = {dw:.4%} is inside the {hw:.4%} no-trade band implied by "
                f"{self.round_trip_bps:.1f} bps cost at {self.annual_vol_pct:.0f}% vol"
            )
        return True, f"|dw| = {dw:.4%} exceeds the {hw:.4%} band"

    def clipped_target(self, current_weight: float, target_weight: float) -> float:
        """Move only to the edge of the band, never all the way to target.

        Trading to the band edge rather than to the target is the standard
        transaction-cost result and it halves realised turnover for the same tracking
        quality.  It is also what makes the band a *band* rather than a trigger.
        """
        ok, _ = self.should_trade(current_weight, target_weight)
        if not ok:
            return current_weight
        hw = self.half_width
        if target_weight > current_weight:
            return target_weight - hw
        return target_weight + hw


def min_notional_gate(notional: float, min_notional: float) -> tuple[bool, str]:
    """Refuse a trade too small to matter: a rebalance deadband on notional.

    ``if amount * price < min_trade_size: skip`` - three lines that stop a rebalancer
    generating a stream of dust orders, each paying a full round trip for a position
    change that rounds to nothing.
    """
    if notional < min_notional:
        return False, f"notional {notional:.4f} is below the {min_notional:.4f} minimum; skipping"
    return True, "notional clears the minimum"


# ----------------------------------------------------------------------
# Netting and scheduling
# ----------------------------------------------------------------------


def net_positions(intents: Iterable[tuple[str, float]]) -> dict[str, float]:
    """Net signed quantities per symbol before anything is sent.

    Trivially simple and worth having as a named function because the alternative -
    two sub-strategies each sending their own order - pays two full round trips to
    arrive at a position one order would have reached.  At 12 bps that is a 12 bps
    self-inflicted loss with no market view attached.
    """
    out: dict[str, float] = {}
    for symbol, qty in intents:
        out[symbol] = out.get(symbol, 0.0) + float(qty)
    return {k: v for k, v in out.items() if v != 0.0}


@dataclass
class RebalanceScheduler:
    """When to look, as distinct from whether to trade.

    Two knobs, deliberately separate:

    * ``interval_s`` - the calendar. Looking more often does not create edge; it creates
      opportunities to trade.
    * a threshold, supplied by :class:`NoTradeBand` - whether the look becomes a trade.

    Keeping them apart is the fix for a very common turnover bug: a
    strategy that rebalances on a schedule with no threshold trades every period by
    construction, and its turnover is set by the schedule rather than by the signal.
    """

    interval_s: float
    band: NoTradeBand
    _last_run: float | None = field(default=None, init=False)

    def due(self, ts: float) -> bool:
        return self._last_run is None or (ts - self._last_run) >= self.interval_s

    def run(self, ts: float, current: dict[str, float], target: dict[str, float]) -> dict[str, float]:
        """Return the weight changes that clear the band. Empty dict means do nothing."""
        if not self.due(ts):
            return {}
        self._last_run = ts
        moves: dict[str, float] = {}
        for symbol in set(current) | set(target):
            c = current.get(symbol, 0.0)
            t = target.get(symbol, 0.0)
            ok, _ = self.band.should_trade(c, t)
            if ok:
                moves[symbol] = self.band.clipped_target(c, t) - c
        return moves

    def expected_annual_round_trips(self) -> float:
        """Upper bound on turnover implied by the schedule alone."""
        return 365.0 * 24.0 * 3600.0 / self.interval_s


@dataclass
class TurnoverBudget:
    """Carver's speed limit as an enforced annual budget, with funding subtracted first.

    The budget is *spent*, not *checked*: every round trip draws it down, and when it is
    gone the throttle refuses new opens for the rest of the period.  A speed limit that
    only appears in a post-hoc report is a speed limit nobody obeyed.
    """

    annual_vol_pct: float
    round_trip_bps: float
    sr_budget: float = 0.13
    holding_sr_cost: float = 0.053  # funding prior at 50% vol, see funding.MEASURED_BASKET_ANNUAL_PCT
    _spent: float = field(default=0.0, init=False)

    @property
    def allowance(self) -> float:
        return carver_speed_limit_round_trips(
            self.annual_vol_pct,
            self.round_trip_bps,
            sr_budget=self.sr_budget,
            holding_sr_cost=self.holding_sr_cost,
        )

    @property
    def remaining(self) -> float:
        return max(0.0, self.allowance - self._spent)

    def spend(self, round_trips: float = 1.0) -> None:
        self._spent += float(round_trips)

    def reset(self) -> None:
        self._spent = 0.0

    def check(self) -> ThrottleDecision:
        if self.remaining <= 0:
            return ThrottleDecision(
                False,
                "speed_limit",
                (
                    f"annual turnover budget exhausted: {self._spent:.1f} of "
                    f"{self.allowance:.1f} round trips used. At {self.annual_vol_pct:.0f}% vol, "
                    f"{self.round_trip_bps:.1f} bps per round trip and {self.holding_sr_cost:.3f} SR "
                    "of funding already charged, further trading spends Sharpe we do not have."
                ),
            )
        return ThrottleDecision(
            True, "speed_limit", f"{self.remaining:.1f} of {self.allowance:.1f} round trips remaining"
        )
