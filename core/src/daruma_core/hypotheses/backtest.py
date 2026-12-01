"""A registered hypothesis tested on the recorded frames (E2), and its verdict (PRD T2').

The lead hypothesis, the one every rival assumes and Daruma does not: when HSKSwap's executable price for a pool is
below the world price by at least a threshold, buying and holding for a while earns more than it costs. Each grid
point (threshold, holding time) is one trial. A trade's return comes from what the frames recorded, the quotes at the
agent's trade size, so the pool's fee and its price impact are inside it. Gas for both swaps is valued at HSK's world
price at entry. Trades never overlap. One entry and one exit are the frames a minute apart, so a holding time is met
at the first frame at or after it.

The verdict (``judge``): insufficient data below ``MIN_TRADES`` trades on the best grid point; killed when its mean net
return is not above zero, its deflated Sharpe probability across every trial of the hypothesis is below 0.95, or the
probability of backtest overfitting is above 0.5; survived otherwise. Nothing is tuned after the fact: the grid and the
kill conditions are registered before any test runs (``registry.py``).
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

import numpy as np

from daruma_core.costs import POOL_SWAP_UNITS, decision_gas_units
from daruma_core.validation.deflated_sharpe import deflated_sharpe_ratio
from daruma_core.validation.pbo import cscv

GAS_PER_SWAP = decision_gas_units(POOL_SWAP_UNITS)
"""One decision's gas, entry or exit, priced as the spine prices it (``daruma_core.costs``, measured in F9); a round
trip is two decisions."""
MIN_TRADES = 30
DSR_MIN = 0.95
PBO_MAX = 0.5
YEAR_S = 365 * 86_400
PBO_GROUPS = 8
HOUR_MS = 3_600_000


@dataclass(frozen=True)
class Point:
    """One frame of one pool, in the units a trade needs."""

    at_ms: int
    buy_in: int
    buy_out: int
    sell_in: int
    sell_out: int
    world_mid: Decimal
    hsk_mid: Decimal
    gas_price_wei: int
    quote_decimals: int
    asset_decimals: int

    @property
    def gap_bps(self) -> Decimal:
        """How far the executable buy price sits from the world price, in basis points (negative: below it)."""
        spent = Decimal(self.buy_in) / Decimal(10) ** self.quote_decimals
        got = Decimal(self.buy_out) / Decimal(10) ** self.asset_decimals
        gap: Decimal = (spent / got - self.world_mid) / self.world_mid * 10_000
        return gap


@dataclass(frozen=True)
class Trade:
    entry_ms: int
    exit_ms: int
    ret: float


def series(frames: Iterable[dict[str, Any]], world: str, decimals: dict[str, tuple[int, int]]) -> list[Point]:
    """The points of the pool that follows ``world`` (HSK, ETH or BTC), skipping frames missing what a trade needs."""
    out: list[Point] = []
    for f in frames:
        if "atMs" not in f:
            continue
        pool = next((p for p in f.get("pools", []) if p.get("world") == world), None)
        refs = f.get("references", {})
        mine, hsk = refs.get(world, {}), refs.get("HSK", {})
        try:
            mid = Decimal(str(mine["snapshot"]["result"]["mid"]))
            hsk_mid = Decimal(str(hsk["snapshot"]["result"]["mid"]))
            if pool is None or "missing" in pool or not pool["buy"]["ok"] or not pool["sell"]["ok"]:
                continue
            qd, ad = decimals[world]
            out.append(Point(int(f["atMs"]), int(pool["buy"]["in"]), int(pool["buy"]["out"]), int(pool["sell"]["in"]),
                             int(pool["sell"]["out"]), mid, hsk_mid, int(f["gasPriceWei"]), qd, ad))  # fmt: skip
        except (KeyError, TypeError, ValueError, ArithmeticError):
            continue  # a frame with a missing source: no trade can be built on it
    return sorted(out, key=lambda p: p.at_ms)


def trades(points: list[Point], threshold_bps: int, hold_s: int) -> list[Trade]:
    """Every trade the rule takes: buy at a frame whose gap is at least ``threshold_bps`` below the world, sell the
    bought amount at the first frame ``hold_s`` later or more; the next entry after the exit."""
    out: list[Trade] = []
    i = 0
    while i < len(points):
        p = points[i]
        if p.gap_bps > -threshold_bps:
            i += 1
            continue
        j = next((k for k in range(i + 1, len(points)) if points[k].at_ms >= p.at_ms + hold_s * 1000), None)
        if j is None:
            break
        q = points[j]
        spent = Decimal(p.buy_in) / 10**p.quote_decimals
        # the bought amount sold at the exit frame's executable price for about the same size
        proceeds = Decimal(p.buy_out) * Decimal(q.sell_out) / Decimal(q.sell_in) / 10**p.quote_decimals
        gas = Decimal(2 * GAS_PER_SWAP * p.gas_price_wei) / 10**18 * p.hsk_mid
        out.append(Trade(p.at_ms, q.at_ms, float((proceeds - spent - gas) / spent)))
        i = j + 1
    return out


@dataclass
class Verdict:
    hypothesis: str
    outcome: str
    """``survived``, ``killed``, ``insufficient data``, or ``interim`` (passing on a shorter record than registered)."""
    reasons: list[str]
    best: dict[str, Any]
    trials: list[dict[str, Any]]
    dsr: dict[str, Any] | None = None
    pbo: dict[str, Any] | None = None
    window: dict[str, Any] = field(default_factory=dict)


def _sharpe_annual(rets: list[float], span_s: float) -> float:
    if len(rets) < 2 or span_s <= 0:
        return 0.0
    sd = float(np.std(rets, ddof=1))
    if sd == 0:
        return 0.0
    per_year = len(rets) / (span_s / YEAR_S)
    return float(np.mean(rets)) / sd * math.sqrt(per_year)


@dataclass(frozen=True)
class Trial:
    threshold_bps: int
    hold_s: int
    trades: tuple[Trade, ...]
    span_s: float

    @property
    def rets(self) -> list[float]:
        return [t.ret for t in self.trades]

    @property
    def mean(self) -> float | None:
        return float(np.mean(self.rets)) if self.trades else None

    @property
    def sharpe_annual(self) -> float:
        return _sharpe_annual(self.rets, self.span_s)

    def view(self) -> dict[str, Any]:
        return {"thresholdBps": self.threshold_bps, "holdS": self.hold_s, "trades": len(self.trades),
                "meanRet": self.mean, "sharpeAnnual": self.sharpe_annual}  # fmt: skip


def judge(name: str, points: list[Point], grid: list[tuple[int, int]]) -> Verdict:
    """Every grid point a trial; the best on mean net return judged on the kill conditions."""
    span_s = (points[-1].at_ms - points[0].at_ms) / 1000 if len(points) > 1 else 0.0
    results = [Trial(t, h, tuple(trades(points, t, h)), span_s) for t, h in grid]
    trials = [r.view() for r in results]
    best = max(results, key=lambda r: (r.mean if r.mean is not None else -math.inf, len(r.trades)))
    window = {"points": len(points), "fromMs": points[0].at_ms if points else None,
              "toMs": points[-1].at_ms if points else None}  # fmt: skip
    if len(best.trades) < MIN_TRADES:
        why = f"the best grid point took {len(best.trades)} trades; {MIN_TRADES} are needed to judge"
        return Verdict(name, "insufficient data", [why], best.view(), trials, window=window)
    reasons: list[str] = []
    rets = best.rets
    if not float(np.mean(rets)) > 0:
        reasons.append(f"the mean net return is {float(np.mean(rets)):.6f}, not above zero after fees and gas")
    sharpes = [r.sharpe_annual for r in results if len(r.trades) >= 2]
    per_year = max(1, round(len(rets) / (span_s / YEAR_S))) if span_s > 0 else 1
    var = float(np.var(sharpes)) if len(sharpes) > 1 else 0.0
    dsr = deflated_sharpe_ratio(rets, n_trials=len(grid), var_trial_sharpe_annual=var, bars_per_year=per_year,
                                trials_source="registered grid")  # fmt: skip
    dsr_d = {k: v for k, v in dsr.as_dict().items() if not isinstance(v, np.ndarray)}
    if dsr.dsr is None or dsr.dsr < DSR_MIN:
        reasons.append(f"the deflated Sharpe probability is {dsr.dsr} over {len(grid)} trials; {DSR_MIN} is needed")
    pbo_d: dict[str, Any] | None = None
    matrix = _hourly_matrix(results, points)
    if matrix.shape[0] >= 2 * PBO_GROUPS:
        p = cscv(matrix, n_groups=PBO_GROUPS)
        pbo_d = {"pbo": p.pbo, "nGroups": p.n_groups, "nCombinations": p.n_combinations,
                 "probOosLoss": p.prob_oos_loss}  # fmt: skip
        if p.pbo > PBO_MAX:
            reasons.append(f"the probability of backtest overfitting is {p.pbo:.3f}; at most {PBO_MAX}")
    elif not reasons:
        # too short a record to measure overfitting is no verdict either way, unless another condition already killed it
        why = f"{matrix.shape[0]} hours of data are too few to measure overfitting ({2 * PBO_GROUPS} needed)"
        return Verdict(name, "insufficient data", [why], best.view(), trials, dsr_d, None, window)
    return Verdict(name, "killed" if reasons else "survived", reasons, best.view(), trials, dsr_d, pbo_d, window)


def _hourly_matrix(results: list[Trial], points: list[Point]) -> np.ndarray:
    """Each trial's net return per hour of the recording, by the hour a trade was entered: what CSCV compares."""
    if not points:
        return np.zeros((0, len(results)))
    start = points[0].at_ms // HOUR_MS
    hours = points[-1].at_ms // HOUR_MS - start + 1
    m = np.zeros((hours, len(results)))
    for n, r in enumerate(results):
        for t in r.trades:
            m[t.entry_ms // HOUR_MS - start, n] += t.ret
    return m
