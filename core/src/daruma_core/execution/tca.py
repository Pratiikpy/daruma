"""Transaction cost analysis: what execution actually cost, live against backtest.

WHY THIS IS THE INSTRUMENT THAT MATTERS MOST IN PRODUCTION
-----------------------------------------------------------
Few trading stacks measure the live-versus-backtest execution gap, and it is the
instrument that catches a blown-up simulation (a large simulated profit that replays as
a loss) in production rather than after it.  :func:`live_vs_backtest_deviation` carries
a timeframe-scaled verdict band for exactly that, extended with the pieces a bare
deviation check lacks.

THE FOUR BENCHMARKS, AND WHY YOU NEED MORE THAN ONE
----------------------------------------------------
* **Decision price** - the price when the signal fired.  Captures everything: latency,
  the queue, the spread, the drift.  The only number that answers "what did the whole
  pipeline cost".
* **Arrival price** - the price when the order reached the venue.  Isolates execution
  from decision latency.
* **Interval VWAP** - the market's own average over the working window.  Isolates skill
  at working an order from the drift everyone ate.
* **Backtest reference** - whatever price the backtester would have used.  The gap
  between this and the fill is the model error, and it is the only benchmark that can
  falsify the simulator.

Reporting one of these is how a tactic gets declared a winner: published queue-reactive
work found two execution tactics that **reverse rank** between a VWAP benchmark and an
arrival-price benchmark, because pegging holds the order in the queue longer and creates
more impact.  So this module scores all four and refuses to summarise to one.

WHAT IS DELIBERATELY INCLUDED THAT MOST REPORTS OMIT
-----------------------------------------------------
* **Missed-trade opportunity cost.**  Harris section 21.1 lists three cost buckets and
  the third - the cost of the trade you did not get - is the one most gate stacks never
  price.  Every post-only order that expires instead of filling is a realised
  opportunity cost, invisible unless the log carries the **counterfactual price** and
  not just the fill flag.  :class:`MissedTrade` carries it.
* **The order-submission snapshot.**  Recording ``(bid, ask, last)`` onto the order at
  submission lets a fill be judged against what was visible when it was decided.
  Without it, every TCA number is computed against a price reconstructed after the fact.
"""

from __future__ import annotations

import enum
import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass

import numpy as np

__all__ = [
    "DeviationVerdict",
    "MissedTrade",
    "SubmissionSnapshot",
    "TcaFill",
    "TcaReport",
    "TcaSummary",
    "analyse_fills",
    "deviation_thresholds_for",
    "live_vs_backtest_deviation",
]


@dataclass(frozen=True)
class SubmissionSnapshot:
    """What was visible when the order was submitted: bid, ask and last at submission.

    Recording this at submission time is the difference between a TCA number and a
    reconstruction.  Reconstructions are always kinder, because the reconstructor knows
    what happened next.
    """

    bid: float
    ask: float
    last: float
    ts: float

    @property
    def mid(self) -> float:
        if self.bid > 0 and self.ask > 0:
            return 0.5 * (self.bid + self.ask)
        return self.last

    @property
    def half_spread_bps(self) -> float:
        m = self.mid
        if m <= 0 or self.ask <= 0 or self.bid <= 0:
            return float("nan")
        return (self.ask - self.bid) / 2.0 / m * 1e4


@dataclass(frozen=True)
class TcaFill:
    """One executed fill with every reference price the analysis needs.

    Missing references are ``None`` rather than silently substituted.  A TCA that
    invents a decision price when none was logged is measuring its own imagination.
    """

    symbol: str
    side: str  # "buy" | "sell"
    fill_price: float
    qty: float
    fill_ts: float
    decision_price: float | None = None
    decision_ts: float | None = None
    arrival_price: float | None = None
    arrival_ts: float | None = None
    interval_vwap: float | None = None
    backtest_reference_price: float | None = None
    submission: SubmissionSnapshot | None = None
    fee_paid_quote: float | None = None

    @property
    def sign(self) -> float:
        return 1.0 if self.side.lower() == "buy" else -1.0

    @property
    def notional(self) -> float:
        return abs(self.fill_price * self.qty)

    def slippage_bps(self, reference: float | None) -> float:
        """Signed cost against a reference. Positive means we paid more than the reference."""
        if reference is None or reference <= 0 or not math.isfinite(reference):
            return float("nan")
        return self.sign * (self.fill_price - reference) / reference * 1e4

    @property
    def latency_s(self) -> float:
        if self.decision_ts is None:
            return float("nan")
        return self.fill_ts - self.decision_ts


@dataclass(frozen=True)
class MissedTrade:
    """An order that did not fill, and what not filling cost.

    Harris's cotton example: a limit price five ticks better cost $137,500 in forgone
    profit.  The opportunity cost of a missed passive order is real, it is often larger
    than the spread that was being saved, and it is invisible in most execution
    reports.
    """

    symbol: str
    side: str
    intended_price: float
    qty: float
    placed_ts: float
    expired_ts: float
    counterfactual_price: float

    @property
    def opportunity_cost_bps(self) -> float:
        """What the trade would have made had it filled, in bps of the intended price.

        Positive means we lost by not filling.  Note the sign: for a buy that never
        filled, a subsequent rise is a loss.
        """
        sign = 1.0 if self.side.lower() == "buy" else -1.0
        return sign * (self.counterfactual_price - self.intended_price) / self.intended_price * 1e4


@dataclass(frozen=True)
class TcaSummary:
    n: int
    mean_bps: float
    median_bps: float
    p90_bps: float
    p99_bps: float
    std_bps: float
    se_bps: float
    total_cost_quote: float
    benchmark: str

    def __str__(self) -> str:
        return (
            f"{self.benchmark}: n={self.n} mean {self.mean_bps:+.3f} +/- {self.se_bps:.3f} bps, "
            f"median {self.median_bps:+.3f}, p90 {self.p90_bps:+.3f}, p99 {self.p99_bps:+.3f}, "
            f"total {self.total_cost_quote:+.4f} quote"
        )


def _summarise(
    fills: Sequence[TcaFill], reference_getter: Callable[[TcaFill], float | None], benchmark: str
) -> TcaSummary | None:
    rows = [(f, f.slippage_bps(reference_getter(f))) for f in fills]
    rows = [(f, b) for f, b in rows if math.isfinite(b)]
    if not rows:
        return None
    bps = np.array([b for _, b in rows], dtype=float)
    cost = float(sum(f.notional * b / 1e4 for f, b in rows))
    return TcaSummary(
        n=len(rows),
        mean_bps=float(bps.mean()),
        median_bps=float(np.median(bps)),
        p90_bps=float(np.percentile(bps, 90)),
        p99_bps=float(np.percentile(bps, 99)),
        std_bps=float(bps.std(ddof=1)) if bps.size > 1 else 0.0,
        se_bps=float(bps.std(ddof=1) / math.sqrt(bps.size)) if bps.size > 1 else float("nan"),
        total_cost_quote=cost,
        benchmark=benchmark,
    )


@dataclass(frozen=True)
class TcaReport:
    """Every benchmark, side by side, plus the fee and the missed trades."""

    by_benchmark: dict[str, TcaSummary]
    total_fee_quote: float
    n_fills: int
    n_missed: int
    missed_opportunity_bps_mean: float
    unreported_benchmarks: tuple[str, ...]

    def __str__(self) -> str:
        lines = [f"TCA over {self.n_fills} fills, fees {self.total_fee_quote:.4f} quote"]
        for s in self.by_benchmark.values():
            lines.append("  " + str(s))
        if self.unreported_benchmarks:
            lines.append("  NOT MEASURED (no reference price logged): " + ", ".join(self.unreported_benchmarks))
        if self.n_missed:
            lines.append(
                f"  missed trades: {self.n_missed}, mean opportunity cost {self.missed_opportunity_bps_mean:+.3f} bps"
            )
        return "\n".join(lines)


def analyse_fills(fills: Sequence[TcaFill], missed: Sequence[MissedTrade] = ()) -> TcaReport:
    """Score a fill list against all four benchmarks and report which were unavailable.

    ``unreported_benchmarks`` is the honest half: a benchmark with no reference price
    logged is not a benchmark that scored zero, and collapsing the two is how an
    execution report reads clean while measuring one thing.
    """
    if not fills:
        raise ValueError("no fills to analyse")

    specs = [
        ("decision", lambda f: f.decision_price),
        ("arrival", lambda f: f.arrival_price),
        ("interval_vwap", lambda f: f.interval_vwap),
        ("backtest_reference", lambda f: f.backtest_reference_price),
        ("submission_mid", lambda f: f.submission.mid if f.submission else None),
    ]
    out: dict[str, TcaSummary] = {}
    missing: list[str] = []
    for name, getter in specs:
        s = _summarise(fills, getter, name)
        if s is None:
            missing.append(name)
        else:
            out[name] = s

    fee = float(sum(abs(f.fee_paid_quote) for f in fills if f.fee_paid_quote is not None))
    opp = [m.opportunity_cost_bps for m in missed]
    return TcaReport(
        by_benchmark=out,
        total_fee_quote=fee,
        n_fills=len(fills),
        n_missed=len(missed),
        missed_opportunity_bps_mean=float(np.mean(opp)) if opp else float("nan"),
        unreported_benchmarks=tuple(missing),
    )


# ----------------------------------------------------------------------
# Live vs backtest deviation, with verdict bands scaled by the backtest's bar size.
# ----------------------------------------------------------------------


class DeviationVerdict(enum.Enum):
    GOOD = "good"
    WARN = "warn"
    BAD = "bad"
    INSUFFICIENT = "insufficient"


def deviation_thresholds_for(timeframe_s: float) -> dict[str, float]:
    """Verdict bands in bps, scaled by the bar the backtest used.

    The metric is ``fill_price - previous_bar_close``, so on a 1-minute bar the previous close is
    essentially a tick away from the fill and 5-15 bps is genuinely good execution.  On
    a 4-hour bar the same metric also captures the **intra-bar drift** between the last
    close and whenever the strategy actually fired - drift that dominates the number and
    has nothing to do with execution quality.  Without widening the bands, every
    long-timeframe strategy would be labelled ``bad`` regardless of how clean the fills
    were.

    Anchors:
      - 1m-30m bars: drift < ~5 bps, fills usually within 10 bps
      - 1h-2h bars:  drift ~10-20 bps, fills within 30-50 bps is normal
      - 4h-12h bars: drift ~30-50 bps in liquid alts, 100+ on news days
      - 1d+ bars:    drift can reach 50-100 bps on any move
    """
    if timeframe_s <= 0:
        timeframe_s = 60.0
    if timeframe_s < 3600:
        return {"good_avg": 5.0, "good_p90": 15.0, "warn_avg": 20.0, "warn_p90": 50.0}
    if timeframe_s < 14400:
        return {"good_avg": 15.0, "good_p90": 40.0, "warn_avg": 50.0, "warn_p90": 120.0}
    if timeframe_s < 86400:
        return {"good_avg": 30.0, "good_p90": 80.0, "warn_avg": 100.0, "warn_p90": 250.0}
    return {"good_avg": 60.0, "good_p90": 150.0, "warn_avg": 200.0, "warn_p90": 500.0}


@dataclass(frozen=True)
class DeviationReport:
    verdict: DeviationVerdict
    n_matched: int
    mean_bps: float
    median_bps: float
    p90_bps: float
    total_cost_quote: float
    thresholds: dict[str, float]
    detail: str

    def __str__(self) -> str:
        return (
            f"[{self.verdict.value.upper()}] n={self.n_matched} mean {self.mean_bps:+.2f} bps, "
            f"median {self.median_bps:+.2f}, p90 {self.p90_bps:+.2f}, cost "
            f"{self.total_cost_quote:+.4f} quote - {self.detail}"
        )


def live_vs_backtest_deviation(
    fills: Sequence[TcaFill], timeframe_s: float, *, min_matched: int = 5
) -> DeviationReport:
    """Compare realised fills to the price the backtest would have used.

    Every fill must carry ``backtest_reference_price`` - the previous *closed* bar's
    close, which is what a vanilla bar backtester fills at.  Fills without it are not
    counted and the shortfall is reported, because a deviation report computed on the
    subset that happened to have a reference is a deviation report about that subset.

    ``INSUFFICIENT`` below ``min_matched`` is a first-class verdict, not a zero.  Five
    fills cannot distinguish a broken fill model from a quiet week.
    """
    rows = [(f, f.slippage_bps(f.backtest_reference_price)) for f in fills if f.backtest_reference_price is not None]
    rows = [(f, b) for f, b in rows if math.isfinite(b)]
    th = deviation_thresholds_for(timeframe_s)

    if len(rows) < min_matched:
        return DeviationReport(
            DeviationVerdict.INSUFFICIENT,
            len(rows),
            float("nan"),
            float("nan"),
            float("nan"),
            0.0,
            th,
            f"only {len(rows)} of {len(fills)} fills carried a backtest reference price "
            f"(need >= {min_matched}). This is not a pass.",
        )

    bps = np.array([b for _, b in rows], dtype=float)
    cost = float(sum(f.notional * b / 1e4 for f, b in rows))
    avg = float(bps.mean())
    med = float(np.median(bps))
    p90 = float(np.percentile(bps, 90))

    if avg <= th["good_avg"] and p90 <= th["good_p90"]:
        v = DeviationVerdict.GOOD
        detail = "live fills track the backtest reference within the good band"
    elif avg <= th["warn_avg"] and p90 <= th["warn_p90"]:
        v = DeviationVerdict.WARN
        detail = (
            "live fills are materially worse than the backtest reference; check the fill "
            "model's assumptions before trusting any backtest result"
        )
    else:
        v = DeviationVerdict.BAD
        detail = (
            "live execution and the backtest reference have diverged beyond the band. "
            "This is the replay signature of a simulated result that does not survive "
            "contact with real fills: stop trading the strategy and re-derive the fill "
            "model."
        )
    return DeviationReport(v, len(rows), avg, med, p90, cost, th, detail)
