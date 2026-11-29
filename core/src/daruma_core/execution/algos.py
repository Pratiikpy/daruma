"""Execution algorithms - TWAP, VWAP, POV, implementation shortfall - all taker-budgeted.

READ THIS BEFORE USING ANY OF THEM
-----------------------------------
At a 6 bps/side taker fee and sigma = 2.5% daily, **temporary impact only equals the
fee at 5.2% of a perp's daily volume**.  Below that participation an execution
scheduler is optimising the smaller term.  At 1% of ADV a trade shaves 2.24 bps of
impact while paying 12 bps of fee on the round trip.

**The fee is path-independent.**  A percentage fee costs the same whether the order goes
out in one piece or a hundred, and Almgren & Chriss prove the same thing algebraically:
``epsilon * sum|n_k| = epsilon * |X|``.  So slicing does not cost extra fees, and any
claim that it does is wrong.

What slicing actually trades is **impact against timing risk**:

* impact falls from ``eta sigma p^beta`` to ``eta sigma (p/n)^beta``, a factor
  ``n^{-beta}``, because the participation *rate* falls;
* the dispersion of the achieved price around arrival grows as ``sqrt(T)``.

At small size that trade is bad by an order of magnitude.  In the BTC example from
:mod:`daruma_core.execution.impact`, a 10x slicing at 1% of ADV saves **1.68 bps** of
impact while the p95 adverse timing cost rises from **7.2 bps at 60 s to 15.9 bps at
300 s and 28.9 bps at 900 s**.  So every algorithm here does three things before
returning a schedule:

1. computes the single-shot cost,
2. computes the sliced cost including the timing penalty,
3. **returns the single-shot schedule when slicing loses**, with the arithmetic in the
   message.

:func:`select_algo` is the front door and at small size it answers "one taker order"
almost always.  That is not a failure of the module; it is the module doing its job.
Obizhaeva-Wang reach the same conclusion from theory: with high resilience - and crypto
books refill fast - the optimum collapses toward the discrete block.

WHY THEY EXIST AT ALL
---------------------
Three reasons.  (a) Book size is not fixed: at 100x the capital the crossover binds and
the schedules become correct.  (b) A schedule is the only way to express "work this over
the next hour" to a risk system.  (c) Having the honest version in the repository is how
we stop somebody reaching for a blog-post version that ignores fees.

BENCHMARK CHOICE IS A REPORTING TRAP
------------------------------------
Published queue-reactive work found that two execution tactics **reverse rank** between
a VWAP benchmark and an arrival-price benchmark: pegging to the best holds the order in
the queue longer and therefore creates *more* impact, so it wins on VWAP and loses on
arrival price.  Every schedule here therefore carries its benchmark explicitly, and
:mod:`daruma_core.execution.tca` scores against **both**.
"""

from __future__ import annotations

import enum
import math
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

from .fees import HOUSE_SCHEDULE, FeeSchedule, LiquiditySide
from .impact import almgren_temporary_bps, crossover_participation, should_slice

__all__ = [
    "Benchmark",
    "ChildOrder",
    "Schedule",
    "almgren_chriss_trajectory",
    "implementation_shortfall",
    "pov",
    "select_algo",
    "twap",
    "vwap",
]


class Benchmark(enum.Enum):
    ARRIVAL = "arrival"
    INTERVAL_VWAP = "interval_vwap"
    DECISION = "decision"


@dataclass(frozen=True)
class ChildOrder:
    """One slice. ``liquidity`` is TAKER everywhere in this module, by decision.

    Every algorithm here budgets taker because resting orders suffer adverse selection
    and a maker fill has to be earned by a fill model rather than assumed.  If a child
    order in this package is ever marked MAKER, that is a bug.
    """

    t_offset_s: float
    qty: float
    liquidity: LiquiditySide = LiquiditySide.TAKER

    def __post_init__(self) -> None:
        if self.qty <= 0:
            raise ValueError("child order qty must be > 0")
        if self.liquidity is not LiquiditySide.TAKER:
            raise ValueError(
                "execution algorithms in this package are taker-budgeted. A maker child "
                "order needs a fill model that has earned the maker fill first."
            )


@dataclass(frozen=True)
class Schedule:
    """A full execution plan, with every cost term separate and its own benchmark."""

    algo: str
    children: tuple[ChildOrder, ...]
    horizon_s: float
    benchmark: Benchmark
    est_impact_bps: float
    est_fee_bps: float
    est_timing_bps: float
    rationale: str

    @property
    def total_qty(self) -> float:
        return sum(c.qty for c in self.children)

    @property
    def n_slices(self) -> int:
        return len(self.children)

    @property
    def est_total_bps(self) -> float:
        return self.est_impact_bps + self.est_fee_bps + self.est_timing_bps

    def __str__(self) -> str:
        return (
            f"{self.algo}: {self.n_slices} slices over {self.horizon_s:g}s, "
            f"qty {self.total_qty:g}, est cost {self.est_total_bps:.3f} bps "
            f"(impact {self.est_impact_bps:.3f} + fee {self.est_fee_bps:.3f} + timing "
            f"{self.est_timing_bps:.3f}) vs {self.benchmark.value} | {self.rationale}"
        )


def _single_shot(
    qty: float,
    participation: float,
    daily_vol_pct: float,
    fees: FeeSchedule,
    why: str,
    timing_bps: float = 0.0,
) -> Schedule:
    imp = almgren_temporary_bps(participation, daily_vol_pct).bps
    return Schedule(
        algo="single-taker",
        children=(ChildOrder(0.0, qty),),
        horizon_s=0.0,
        benchmark=Benchmark.ARRIVAL,
        est_impact_bps=imp,
        est_fee_bps=fees.rate_bps(LiquiditySide.TAKER),
        est_timing_bps=timing_bps,
        rationale=why,
    )


def _cost_of(
    n: int,
    participation: float,
    daily_vol_pct: float,
    fees: FeeSchedule,
    timing_bps_single: float = 0.0,
) -> tuple[float, float, float]:
    """(impact_bps, fee_bps, timing_bps) for ``n`` slices spread over ``n`` x the window.

    Impact is ``almgren(p/n)`` in bps of **total** notional - not ``n`` times it, because
    each slice's cost is a percentage of its own notional and the slices sum to the
    whole.  The fee is ``taker_bps``, flat, for the same reason: a percentage fee is
    path-independent.  Timing grows as ``sqrt(n)``.
    """
    imp = almgren_temporary_bps(participation / n, daily_vol_pct).bps
    fee = fees.rate_bps(LiquiditySide.TAKER)
    timing = timing_bps_single * math.sqrt(n)
    return imp, fee, timing


def twap(
    qty: float,
    horizon_s: float,
    n_slices: int,
    *,
    participation: float,
    daily_vol_pct: float,
    timing_bps_single: float = 0.0,
    fees: FeeSchedule = HOUSE_SCHEDULE,
    force: bool = False,
) -> Schedule:
    """Equal quantity at equal time intervals.

    The simplest schedule and the one with the fewest assumptions: it does not need a
    volume forecast, it cannot be gamed by a volume spike, and its only claim is that
    time-averaging reduces the variance of the achieved price around the interval mean.
    It does **not** reduce expected cost against an arrival benchmark - the expected
    drift over the window is the same whether you trade at the start or spread out.  What
    it reduces is *impact*, by cutting the participation rate; what it buys is *timing
    dispersion*, which grows as sqrt(T).  It does not cost extra fees: a percentage fee
    is path-independent.

    Returns a single-shot schedule instead when the arithmetic says slicing loses,
    unless ``force=True``.
    """
    if qty <= 0:
        raise ValueError("qty must be > 0")
    if n_slices < 1:
        raise ValueError("n_slices must be >= 1")
    if horizon_s < 0:
        raise ValueError("horizon_s must be >= 0")

    ok, msg = should_slice(participation, daily_vol_pct, n_slices, timing_bps_single=timing_bps_single)
    if not ok and not force:
        return _single_shot(qty, participation, daily_vol_pct, fees, f"TWAP refused: {msg}", timing_bps_single)

    step = horizon_s / n_slices if n_slices else 0.0
    children = tuple(ChildOrder((i + 1) * step, qty / n_slices) for i in range(n_slices))
    imp, fee, timing = _cost_of(n_slices, participation, daily_vol_pct, fees, timing_bps_single)
    return Schedule(
        algo="twap",
        children=children,
        horizon_s=horizon_s,
        benchmark=Benchmark.INTERVAL_VWAP,
        est_impact_bps=imp,
        est_fee_bps=fee,
        est_timing_bps=timing,
        rationale=msg + (" (forced)" if force and not ok else ""),
    )


def vwap(
    qty: float,
    horizon_s: float,
    volume_profile: Sequence[float],
    *,
    participation: float,
    daily_vol_pct: float,
    timing_bps_single: float = 0.0,
    fees: FeeSchedule = HOUSE_SCHEDULE,
    force: bool = False,
) -> Schedule:
    """Quantity proportional to a forecast volume profile.

    ``volume_profile`` is the expected share of the window's volume in each bucket; it
    is normalised here, so raw expected volumes are fine.

    The load-bearing caveat: a VWAP schedule is only as good as the profile, and a
    profile fitted on the *same* period you then execute in is a look-ahead.  Fit it on
    strictly prior data - a trailing median of the same time-of-day bucket is the
    standard construction and it is causal.

    **Measured on six major perps in earlier research** (not reproduced in this
    repository): crypto has no session, so the profile is a 24-hour shape, peaking at
    **14:00 UTC** and troughing at **21:00 UTC**, with a peak-to-trough ratio of
    **2.8x-3.7x** and a peak-to-flat ratio of only **1.7x-2.05x**.  An equity U-curve is
    5-10x.  So a VWAP
    schedule on a crypto perp is close to a TWAP: the busiest hour carries about twice
    the flat share, not ten times, so the impact a volume-weighted schedule saves over a
    flat one is small - and the timing dispersion it buys by stretching the window is not.
    """
    if qty <= 0:
        raise ValueError("qty must be > 0")
    prof = np.asarray(volume_profile, dtype=float)
    if prof.size < 1:
        raise ValueError("volume_profile must be non-empty")
    if np.any(prof < 0):
        raise ValueError("volume_profile must be non-negative")
    tot = float(prof.sum())
    if tot <= 0:
        raise ValueError(
            "volume_profile sums to zero: there is no forecast volume to participate in. "
            "Refusing to schedule against a profile that says the market is closed."
        )

    n = int(prof.size)
    ok, msg = should_slice(participation, daily_vol_pct, n, timing_bps_single=timing_bps_single)
    if not ok and not force:
        return _single_shot(qty, participation, daily_vol_pct, fees, f"VWAP refused: {msg}", timing_bps_single)

    w = prof / tot
    step = horizon_s / n
    children = tuple(ChildOrder((i + 1) * step, qty * float(w[i])) for i in range(n) if w[i] > 0)
    imp, fee, timing = _cost_of(len(children), participation, daily_vol_pct, fees, timing_bps_single)
    return Schedule(
        algo="vwap",
        children=children,
        horizon_s=horizon_s,
        benchmark=Benchmark.INTERVAL_VWAP,
        est_impact_bps=imp,
        est_fee_bps=fee,
        est_timing_bps=timing,
        rationale=msg + "; profile must be fitted on strictly prior data or it is a look-ahead",
    )


def pov(
    qty: float,
    target_participation: float,
    forecast_volume_per_bucket: Sequence[float],
    bucket_s: float,
    *,
    daily_vol_pct: float,
    timing_bps_single: float = 0.0,
    fees: FeeSchedule = HOUSE_SCHEDULE,
    max_buckets: int = 1000,
    force: bool = False,
) -> Schedule:
    """Percentage-of-volume: take a fixed share of each bucket's volume until done.

    POV is the only schedule here whose *horizon is an output*, not an input: you say
    what fraction of the market you are willing to be and the market decides how long it
    takes.  That is its virtue and its hazard - in a volume drought it never completes,
    which is why ``max_buckets`` exists and why the schedule reports the residual.

    Note the arithmetic from the module docstring: at constant participation the
    executed VWAP equals the market VWAP over the window regardless of the rate, so POV
    does not reduce *timing* cost. It reduces *impact*, which at small size is already
    the smaller term.
    """
    if qty <= 0:
        raise ValueError("qty must be > 0")
    if not (0 < target_participation <= 1.0):
        raise ValueError("target_participation must be in (0, 1]")
    vols = np.asarray(forecast_volume_per_bucket, dtype=float)
    if vols.size < 1 or np.any(vols < 0):
        raise ValueError("forecast_volume_per_bucket must be non-empty and non-negative")

    remaining = float(qty)
    children: list[ChildOrder] = []
    for i, v in enumerate(vols[:max_buckets]):
        if remaining <= 0:
            break
        take = min(remaining, target_participation * float(v))
        if take <= 0:
            continue
        children.append(ChildOrder((i + 1) * bucket_s, take))
        remaining -= take

    n = max(1, len(children))
    ok, msg = should_slice(target_participation, daily_vol_pct, n, timing_bps_single=timing_bps_single)
    if not ok and not force:
        return _single_shot(qty, target_participation, daily_vol_pct, fees, f"POV refused: {msg}", timing_bps_single)

    imp, fee, timing = _cost_of(n, target_participation, daily_vol_pct, fees, timing_bps_single)
    note = msg
    if remaining > 1e-12:
        note += (
            f"; RESIDUAL {remaining:g} of {qty:g} unfilled after {len(children)} buckets - "
            "POV does not guarantee completion and the residual is not silently dropped"
        )
    return Schedule(
        algo="pov",
        children=tuple(children),
        horizon_s=bucket_s * len(children),
        benchmark=Benchmark.INTERVAL_VWAP,
        est_impact_bps=imp,
        est_fee_bps=fee,
        est_timing_bps=timing,
        rationale=note,
    )


def almgren_chriss_trajectory(
    total_qty: float,
    horizon_s: float,
    n_slices: int,
    *,
    sigma_per_sqrt_s: float,
    eta: float,
    gamma: float = 0.0,
    risk_aversion: float,
) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.float64], float]:
    """The exact Almgren-Chriss holdings path, trade list, and half-life.

    Equations (16)-(18) of Almgren & Chriss (2000):

        eta_tilde = eta - gamma * tau / 2                       (requires eta_tilde > 0)
        kappa_tilde^2 = risk_aversion * sigma^2 / eta_tilde
        (2 / tau^2)(cosh(kappa tau) - 1) = kappa_tilde^2
        x_j = sinh(kappa (T - t_j)) / sinh(kappa T) * X
        n_j = 2 sinh(kappa tau / 2) / sinh(kappa T) * cosh(kappa (T - t_{j-1/2})) * X

    The half-life ``tau* = 1/kappa`` is *"the intrinsic time scale of the trade"* and is
    **independent of the imposed horizon T**: with positive risk aversion the trader
    liquidates on scale ``tau*`` even as ``T -> infinity``.  That is the one genuinely
    useful output, and it answers "how long may we take" without a horizon guess.

    Returns ``(holdings, trades, half_life_s)``.  ``holdings`` has ``n_slices + 1``
    entries from ``X`` down to ``0``; ``trades`` has ``n_slices``.

    REJECTED alongside it: linear temporary impact, which is the assumption this path
    rests on and which the same author's 2005 data rejected (``beta = 0.600 +/- 0.038``).
    Use this for the *shape* and the half-life, never for a cost number - for cost, use
    :mod:`daruma_core.execution.impact`, which uses the concave form.
    """
    if total_qty <= 0:
        raise ValueError("total_qty must be > 0")
    if n_slices < 1:
        raise ValueError("n_slices must be >= 1")
    if horizon_s <= 0:
        raise ValueError("horizon_s must be > 0")
    if eta <= 0:
        raise ValueError("eta must be > 0")
    if risk_aversion <= 0:
        raise ValueError(
            "risk_aversion must be > 0. At lambda = 0 the optimal path is a straight "
            "line (pure TWAP) and the half-life is infinite; use twap() for that case."
        )

    tau = horizon_s / n_slices
    eta_tilde = eta - 0.5 * gamma * tau
    if eta_tilde <= 0:
        raise ValueError(
            f"eta_tilde = eta - gamma*tau/2 = {eta_tilde:g} <= 0: the cost function is not "
            "strictly convex and the problem has no interior optimum. Reduce gamma, "
            "increase eta, or lengthen the slice."
        )
    kappa_tilde_sq = risk_aversion * sigma_per_sqrt_s**2 / eta_tilde
    # Solve (2/tau^2)(cosh(kappa tau) - 1) = kappa_tilde^2 exactly.
    arg = 1.0 + 0.5 * kappa_tilde_sq * tau**2
    kappa = math.acosh(arg) / tau if arg > 1.0 else 0.0
    if kappa <= 0:
        # Degenerate: risk aversion is negligible relative to impact -> linear path.
        holdings = total_qty * (1.0 - np.arange(n_slices + 1) / n_slices)
        return holdings, -np.diff(holdings), float("inf")

    t = np.arange(n_slices + 1) * tau
    holdings = total_qty * np.sinh(kappa * (horizon_s - t)) / math.sinh(kappa * horizon_s)
    holdings[-1] = 0.0
    trades = -np.diff(holdings)
    return holdings, trades, 1.0 / kappa


def implementation_shortfall(
    qty: float,
    horizon_s: float,
    n_slices: int,
    *,
    participation: float,
    daily_vol_pct: float,
    timing_bps_single: float = 0.0,
    risk_aversion: float = 1e-6,
    eta: float = 1e-6,
    fees: FeeSchedule = HOUSE_SCHEDULE,
    force: bool = False,
) -> Schedule:
    """Almgren-Chriss implementation-shortfall schedule, front-loaded, taker-budgeted.

    Front-loading is the point: an IS schedule trades faster than TWAP early, because
    unexecuted quantity carries price risk and the risk-averse trader pays impact to
    retire it.  The trade-off is traced by one scalar ``risk_aversion``, and the
    resulting frontier is Almgren-Chriss's ``(E, V)`` pair in different units (dollars
    vs dollars squared) - the correct shape for any sizing decision.

    But the same paper contains the result that retires it at small size: the
    ``epsilon * |X|`` term - half the spread plus fees - is **path-independent**.  No
    execution schedule can reduce it.  A 0.12% round trip *is* that term, and
    Almgren's own algebra therefore says the fee is not an execution problem, it is a
    turnover problem.
    """
    if qty <= 0:
        raise ValueError("qty must be > 0")
    ok, msg = should_slice(participation, daily_vol_pct, n_slices, timing_bps_single=timing_bps_single)
    if not ok and not force:
        return _single_shot(qty, participation, daily_vol_pct, fees, f"IS refused: {msg}", timing_bps_single)

    sigma_per_sqrt_s = (daily_vol_pct / 100.0) / math.sqrt(86400.0)
    _, trades, half_life = almgren_chriss_trajectory(
        qty,
        horizon_s,
        n_slices,
        sigma_per_sqrt_s=sigma_per_sqrt_s,
        eta=eta,
        risk_aversion=risk_aversion,
    )
    tau = horizon_s / n_slices
    children = tuple(ChildOrder((i + 1) * tau, float(q)) for i, q in enumerate(trades) if q > 0)
    imp, fee, timing = _cost_of(len(children), participation, daily_vol_pct, fees, timing_bps_single)
    return Schedule(
        algo="implementation-shortfall",
        children=children,
        horizon_s=horizon_s,
        benchmark=Benchmark.ARRIVAL,
        est_impact_bps=imp,
        est_fee_bps=fee,
        est_timing_bps=timing,
        rationale=(
            f"{msg}; AC half-life tau* = {half_life:.1f}s (independent of the imposed horizon). "
            "The epsilon|X| term - spread plus fees - is path-independent and no schedule reduces it."
        ),
    )


def select_algo(
    qty: float,
    adv_base: float,
    horizon_s: float,
    *,
    daily_vol_pct: float,
    timing_bps_single: float = 0.0,
    fees: FeeSchedule = HOUSE_SCHEDULE,
    volume_profile: Sequence[float] | None = None,
    max_slices: int = 20,
) -> Schedule:
    """Pick a schedule, and be prepared to answer "one order".

    The decision rule, in order:

    1. If participation is below the impact/fee crossover, the fee dominates and the
       impact that slicing could save is smaller than the timing risk it buys.
       **Single taker order.**  At sigma = 2.5% and a 6 bps fee the crossover is 5.17%
       of daily volume; a small book is orders of magnitude below it.
    2. Above the crossover, choose the ``n`` that minimises
       ``impact(p/n) + fee + timing * sqrt(n)``, preferring VWAP when a causal volume
       profile is available (it participates where the liquidity is) and TWAP when it is
       not (it makes no forecast).
    3. Never return a schedule whose estimated cost exceeds the single-shot cost.

    ``timing_bps_single`` should come from a measurement - the p95 adverse timing cost
    at the single-shot horizon.  At its default of 0 the timing term vanishes and the
    selector will slice much more readily than is wise, so pass the measured number in
    production.
    """
    if qty <= 0:
        raise ValueError("qty must be > 0")
    if adv_base <= 0:
        raise ValueError("adv_base must be > 0")
    participation = qty / adv_base
    taker_bps = fees.rate_bps(LiquiditySide.TAKER)
    crossover = crossover_participation(taker_bps, daily_vol_pct)

    if participation < crossover:
        return _single_shot(
            qty,
            participation,
            daily_vol_pct,
            fees,
            (
                f"participation {participation:.4%} is below the {crossover:.2%} impact/fee "
                f"crossover at sigma={daily_vol_pct:.1f}%/day and a {taker_bps:.1f} bps taker fee. "
                "Slicing here optimises the smaller term and buys timing risk with it."
            ),
            timing_bps=timing_bps_single,
        )

    single = _single_shot(qty, participation, daily_vol_pct, fees, "reference", timing_bps=timing_bps_single)
    best = single
    for n in range(2, max_slices + 1):
        imp, fee, timing = _cost_of(n, participation, daily_vol_pct, fees, timing_bps_single)
        if imp + fee + timing >= best.est_total_bps:
            continue
        if volume_profile is not None and len(volume_profile) >= n:
            prof = list(volume_profile)[:n]
            cand = vwap(
                qty,
                horizon_s,
                prof,
                participation=participation,
                daily_vol_pct=daily_vol_pct,
                timing_bps_single=timing_bps_single,
                fees=fees,
                force=True,
            )
        else:
            cand = twap(
                qty,
                horizon_s,
                n,
                participation=participation,
                daily_vol_pct=daily_vol_pct,
                timing_bps_single=timing_bps_single,
                fees=fees,
                force=True,
            )
        if cand.est_total_bps < best.est_total_bps:
            best = cand
    if best is single:
        return _single_shot(
            qty,
            participation,
            daily_vol_pct,
            fees,
            (
                f"participation {participation:.4%} exceeds the {crossover:.2%} crossover but no "
                f"slicing up to n={max_slices} beat the single-shot cost of "
                f"{single.est_total_bps:.3f} bps"
            ),
            timing_bps=timing_bps_single,
        )
    return best
