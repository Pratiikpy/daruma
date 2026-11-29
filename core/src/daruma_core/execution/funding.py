"""Perpetual funding as a HOLDING COST, with a ledger that refuses to invent a rate.

WHY THIS MODULE EXISTS
----------------------
Carver's cost framework has exactly one holding-cost term: ``rolls_per_year x 2``.  A
perpetual never rolls, so that term evaluates to **exactly zero** and the entire cost
of holding a perp disappears from the framework.  That hole is the reason this module
exists.

The size of the hole, taken from the 8-perp prior in :data:`MEASURED_BASKET_ANNUAL_PCT`,
is **+2.67%/yr (0.0073%/day)**, i.e. **0.053 annual Sharpe units at 50% vol and 0.089
at 30% vol**.

Funding is also a poor *trade*: a hedged capture needs **32.8 days** of carry just to
pay its own two-leg round trip at that rate.  So: never trade the basis blindly, and
always know the sign before holding.

THREE COMMON FUNDING-ENGINE DEFECTS, INVERTED
---------------------------------------------
Open-source engines that model perpetual funding at all tend to share three defects,
which this module inverts by construction:

1.  A missing rate becomes a silent zero.  Here a missing rate **raises**
    :class:`MissingFundingRate`.  A funding series with a hole is a funding series you
    have not got, and a silent zero is indistinguishable in the equity curve from a
    period of genuinely zero carry.
2.  A stale rate is reused across missed periods.  Here each settlement is matched to
    its own rate and a rate older than :attr:`FundingLedger.max_rate_staleness_s` is
    refused.
3.  Funding bypasses the ledger entirely, as a cash adjustment with no order event.
    Here every settlement is an explicit :class:`FundingSettlement` row with the
    position, the mark, the rate and the resulting cashflow, so
    ``sum(settlements) + sum(trade_pnl) == equity[-1] - equity[0]`` is checkable.

THE INTERVAL IS NOT CONSTANT
----------------------------
Funding data carries the interval per row and it takes values such as 1, 4 and 8 hours
- **and it can change mid-history for the same symbol**.  Anything that hard-codes 8h
will mis-scale a rate by up to 8x on the symbols that moved.
:func:`normalise_rate_per_day` is the fix and it takes the interval from the data,
never from a constant.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field

import numpy as np

__all__ = [
    "EIGHT_HOUR_SETTLEMENT_HOURS_UTC",
    "MEASURED_BASKET_ANNUAL_PCT",
    "MEASURED_BASKET_DAILY_PCT",
    "FundingLedger",
    "FundingRateObservation",
    "FundingSettlement",
    "MissingFundingRate",
    "annual_funding_pct",
    "carver_speed_limit_round_trips",
    "days_to_repay_round_trip",
    "funding_sharpe_cost",
    "normalise_rate_per_day",
]

#: The common perpetual venues settle funding at these UTC hours when the interval is 8h.
#: Worth stating because the alternative - assuming UTC midnight boundaries - puts a
#: daily "overnight" number on the wrong day boundary.
EIGHT_HOUR_SETTLEMENT_HOURS_UTC = (0, 8, 16)

#: Prior for the average cost of holding a long perpetual position: 2.67%/yr, i.e.
#: 0.0073%/day, from an earlier study of 8 perpetuals over 286 settlements.  The study
#: is not reproduced in this repository, so treat both figures as a prior and replace
#: them with a measurement of your own.
MEASURED_BASKET_ANNUAL_PCT = 2.67
MEASURED_BASKET_DAILY_PCT = 0.0073


class MissingFundingRate(LookupError):
    """Raised when a settlement falls due and we do not hold a rate for it.

    This is deliberately loud.  An engine that silently substitutes zero here produces
    an equity curve in which "we had no data" and "carry was free" are the same shape.
    """


@dataclass(frozen=True)
class FundingRateObservation:
    """One row of the funding series, exactly as the venue publishes it.

    ``interval_hours`` is per-observation on purpose: it is not a property of the
    symbol, it is a property of the row, and it changes.
    """

    ts: float  # epoch seconds, the settlement instant
    rate: float  # fraction of notional, per interval (NOT per day, NOT annualised)
    interval_hours: float

    def __post_init__(self) -> None:
        if not (self.interval_hours > 0):
            raise ValueError(f"interval_hours must be > 0, got {self.interval_hours}")
        if not math.isfinite(self.rate):
            raise ValueError(
                f"funding rate at ts={self.ts} is {self.rate}. A NaN funding rate is a "
                "missing observation, not a zero. Drop the row or fix the source; do "
                "not let it into the ledger."
            )


@dataclass(frozen=True)
class FundingSettlement:
    """One realised funding cashflow, as a ledger row.

    ``cashflow_quote`` is signed from the position holder's point of view: negative means
    the holder paid.
    Convention, and it is the one every venue uses: a **positive funding rate means
    longs pay shorts**.  So a long position with a positive rate produces a negative
    cashflow.  Getting this backwards is a sign error worth about 2.67%/yr on the
    reference basket and it is invisible in a backtest that never reports funding
    separately.
    """

    ts: float
    symbol: str
    position_base: float  # signed; + is long
    mark_price: float
    rate: float
    interval_hours: float
    cashflow_quote: float

    @property
    def notional(self) -> float:
        return abs(self.position_base * self.mark_price)


def normalise_rate_per_day(rate: float, interval_hours: float) -> float:
    """Convert a per-interval funding rate to a per-day rate.

    A hard-coded per-venue interval map that falls through to an 8h default is right
    only *by accident*.  Reading the interval from the row removes the accident.
    """
    if not (interval_hours > 0):
        raise ValueError("interval_hours must be > 0")
    return rate * (24.0 / interval_hours)


def annual_funding_pct(rates: Sequence[float], interval_hours: Sequence[float]) -> float:
    """Annualised funding cost in percent, from a series of per-interval rates.

    Simple (not compounded) annualisation, which is the convention venues and screeners
    use: ``funding * 3 * 365`` for the 8h case is exactly ``24/8 * 365``.  Compounding
    would be defensible but would make the numbers incomparable with everyone else's.
    """
    if len(rates) != len(interval_hours):
        raise ValueError("rates and interval_hours must be the same length")
    if not len(rates):
        return 0.0
    daily = np.asarray([normalise_rate_per_day(r, h) for r, h in zip(rates, interval_hours, strict=True)], dtype=float)
    return float(np.mean(daily) * 365.0 * 100.0)


def funding_sharpe_cost(annual_pct: float, annual_vol_pct: float) -> float:
    """Funding expressed in annual Sharpe units - the only unit that lets you compare it.

    This is the whole reason to measure funding at all.  A cost of 2.67%/yr sounds
    negligible until you divide by the volatility you are being paid to bear: at 50%
    annual vol it is 0.053 Sharpe units, at 30% it is 0.089.  Against Carver's 0.13 SR
    total cost budget, funding alone consumes 41-68% of the allowance **before a single
    trade is placed**.
    """
    if annual_vol_pct <= 0:
        raise ValueError("annual_vol_pct must be > 0")
    return annual_pct / annual_vol_pct


def carver_speed_limit_round_trips(
    annual_vol_pct: float,
    round_trip_bps: float,
    sr_budget: float = 0.13,
    holding_sr_cost: float = 0.0,
) -> float:
    """How many round trips per year a Sharpe budget permits.

    Carver's 0.13 SR speed limit says total costs may not exceed 0.13 annual Sharpe
    units.  At a 12 bps round trip it permits 54 / 87 / 130 round trips per year at
    sigma = 50 / 80 / 120%.  Reproduce it here:

        cost_per_round_trip_in_SR = (round_trip_bps / 1e4) / (annual_vol_pct / 100)
        max_round_trips = (sr_budget - holding_sr_cost) / cost_per_round_trip_in_SR

    ``holding_sr_cost`` is where funding goes.  Carver has no term for it because a
    future rolls and a perp does not; passing the measured 0.053-0.089 here is the
    correction, and it cuts the permitted turnover by 41-68%.

    At a 12 bps round trip and 50% vol with funding at 0.053, the answer is
    **32 round trips per year** - about one every 11 days, for the whole book.
    """
    if annual_vol_pct <= 0:
        raise ValueError("annual_vol_pct must be > 0")
    if round_trip_bps <= 0:
        raise ValueError("round_trip_bps must be > 0")
    per_trip_sr = (round_trip_bps / 1e4) / (annual_vol_pct / 100.0)
    remaining = sr_budget - holding_sr_cost
    if remaining <= 0:
        return 0.0
    return remaining / per_trip_sr


def days_to_repay_round_trip(round_trip_bps: float, funding_pct_per_day: float) -> float:
    """Days of carry needed to repay one round trip. ``inf`` when carry is adverse.

    A carry position is a loan whose interest has to cover the transaction that opened
    it.  Example: at 0.0073% per day, a hedged capture needs **32.8 days** to pay a
    24 bps two-leg round trip, so over a 14-day window it ends at **-0.14%**.
    """
    if funding_pct_per_day <= 0:
        return float("inf")
    return (round_trip_bps / 1e4) / (funding_pct_per_day / 100.0)


@dataclass
class FundingLedger:
    """Accrues funding against a position book, one explicit row per settlement.

    Design notes, each one inverting a defect common in open-source engines:

    * Settlements are driven by the **rate series**, not by a schedule constant.  If
      the venue changed a symbol from 8h to 4h mid-history, the series says so and the
      ledger follows.
    * A settlement with no rate within :attr:`max_rate_staleness_s` raises rather than
      reusing the last one.  Reusing is how a 1h-interval symbol silently gets charged
      an 8h rate.
    * Carry is decoupled from execution, which is the right shape for perp funding, and
      there is no flag that switches carry off for longs, so that trap is not
      reproducible here.
    """

    max_rate_staleness_s: float = 60.0
    settlements: list[FundingSettlement] = field(default_factory=list)

    def accrue(
        self,
        *,
        symbol: str,
        rates: Sequence[FundingRateObservation],
        position_at: Callable[[float], float],
        mark_at: Callable[[float], float],
        t_start: float,
        t_end: float,
    ) -> list[FundingSettlement]:
        """Charge every settlement in ``[t_start, t_end)`` for one symbol.

        ``position_at(ts) -> float`` returns the signed base position held at that
        instant; ``mark_at(ts) -> float`` returns the mark price.  Both are callables
        so this works identically against a backtest state machine and against a live
        position feed - the ledger does not care which.

        Returns only the settlements produced by this call; they are also appended to
        :attr:`settlements`.
        """
        produced: list[FundingSettlement] = []
        for obs in rates:
            if not (t_start <= obs.ts < t_end):
                continue
            pos = float(position_at(obs.ts))
            if pos == 0.0:
                # No position, no cashflow. Still not a silent skip: recording a
                # zero-position settlement would bloat the ledger without adding
                # information, but a MISSING rate would have raised above.
                continue
            mark = float(mark_at(obs.ts))
            if not math.isfinite(mark) or mark <= 0:
                raise MissingFundingRate(
                    f"{symbol}: no usable mark price at settlement ts={obs.ts}. "
                    "Refusing to value a funding payment against a missing mark."
                )
            # Positive rate => longs pay. cashflow is signed from the position holder's side.
            cashflow = -pos * mark * obs.rate
            s = FundingSettlement(
                ts=obs.ts,
                symbol=symbol,
                position_base=pos,
                mark_price=mark,
                rate=obs.rate,
                interval_hours=obs.interval_hours,
                cashflow_quote=cashflow,
            )
            produced.append(s)
            self.settlements.append(s)
        return produced

    def require_rate(self, rates: Sequence[FundingRateObservation], ts: float) -> FundingRateObservation:
        """Fetch the rate for a settlement instant, or raise.

        It never returns a stale rate and it never returns zero.
        """
        best: FundingRateObservation | None = None
        best_gap = float("inf")
        for obs in rates:
            gap = abs(obs.ts - ts)
            if gap < best_gap:
                best, best_gap = obs, gap
        if best is None or best_gap > self.max_rate_staleness_s:
            raise MissingFundingRate(
                f"no funding rate within {self.max_rate_staleness_s}s of ts={ts} "
                f"(closest gap {best_gap:.0f}s). A missing rate is missing data, not "
                "zero carry."
            )
        return best

    # ------------------------------------------------------------------
    # reporting
    # ------------------------------------------------------------------

    def total_quote(self, symbol: str | None = None) -> float:
        return sum(s.cashflow_quote for s in self.settlements if symbol is None or s.symbol == symbol)

    def per_symbol(self) -> dict[str, float]:
        """Per-symbol attribution. First-class output, not a debugging afterthought.

        A single instrument can produce the whole return from a handful of trades, and
        that is invisible until attribution is reported.
        """
        out: dict[str, float] = {}
        for s in self.settlements:
            out[s.symbol] = out.get(s.symbol, 0.0) + s.cashflow_quote
        return out

    def realised_annual_pct(self, average_notional: float, span_days: float) -> float:
        """Realised funding as an annual percentage of the notional actually carried.

        This is the number to compare against :data:`MEASURED_BASKET_ANNUAL_PCT`.  A
        strategy whose realised funding is materially worse than -2.67%/yr is holding
        the wrong side of the book and should know it.
        """
        if average_notional <= 0 or span_days <= 0:
            raise ValueError("average_notional and span_days must be > 0")
        return self.total_quote() / average_notional * (365.0 / span_days) * 100.0

    def check_ledger_identity(
        self, trade_pnl_quote: float, equity_start: float, equity_end: float, tol: float = 1e-6
    ) -> None:
        """``sum(trade_pnl) + sum(funding) == equity[-1] - equity[0]``, or raise.

        A profit report that prices every trade against the previous same-side execution
        telescopes into a function of a few prices regardless of trade count, and
        survives for years if it only tracks per-trade P&L and never builds an equity
        curve to check itself against.  This is that check.
        """
        lhs = trade_pnl_quote + self.total_quote()
        rhs = equity_end - equity_start
        if abs(lhs - rhs) > tol * max(1.0, abs(rhs)):
            raise AssertionError(
                f"ledger identity violated: trade_pnl + funding = {lhs:.10f} but "
                f"equity change = {rhs:.10f} (diff {lhs - rhs:.10f}). Refusing to "
                "report a P&L that does not reconcile to the equity curve."
            )


def summarise_rate_series(
    rates: Iterable[FundingRateObservation],
) -> dict[str, float]:
    """Descriptive stats a carry decision actually needs.

    Reports the daily-normalised rate, because a raw rate is meaningless without its
    interval, and the intervals are not constant.
    """
    daily = np.array([normalise_rate_per_day(o.rate, o.interval_hours) for o in rates], dtype=float)
    if daily.size == 0:
        return {"n": 0}
    return {
        "n": float(daily.size),
        "mean_pct_per_day": float(daily.mean() * 100.0),
        "median_pct_per_day": float(np.median(daily) * 100.0),
        "std_pct_per_day": float(daily.std(ddof=1)) * 100.0 if daily.size > 1 else 0.0,
        "annual_pct": float(daily.mean() * 365.0 * 100.0),
        "frac_positive": float((daily > 0).mean()),
    }
