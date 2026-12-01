"""The governed and the ungoverned twin, with a random band, on the same recorded frames (PRD V6).

Adapted from ``t2-sentiment-agent``'s ``analysis/twin.py`` and ``baselines.py`` (Prateek's own repository): two arms
from one simulator, so the difference between them is the kernel alone; every intervention reported with what it
prevented and what it gave up, whatever they show; a coin-flip band of seeded random entries beside both.

**The signals** are the registered rule's own (``hypotheses/registry.py``): buy when HSKSwap's executable price for 20
USDT is at least a threshold below the world price, hold for a set time; one grid point is one rule. Nothing is chosen
after seeing the data: every grid point of every hypothesis is reported.

**The ungoverned arm** trades every signal at the recorded 20 USDT with nothing in its way: exactly E3's backtest
(``backtest.trades``), the same quotes, fees, impact and gas.

**The governed arm** sends the same signals, in order, to the real kernel (``kernel.rule``) with facts built from the
same frame the way the spine builds them from the chain (``spine/facts.py``): the pool's spot and 450-second average,
its liquidity, the world reference converted to a tick by the keeper's own ``tick_for_price``, the recorded quote and
gas,
and a paper vault under the mainnet's first mandate (``initial_mandate(177)``), the book's probation tier (20 decisions
at 50%, ``Deploy.s.sol``) and ``PAPER_NAV`` of 100 USDT, carried from trade to trade: the day's counters, the position,
the value. The tokens' safety verdicts are B12's: WHSK, WETH and WBTC pass on a mainnet fork. What the kernel approves
is bought and sold at the recorded quotes, pro rata from 20 USDT when it narrowed the size; gas is the same per swap.
On a fresh paper vault the kernel's own sizing binds first: until 20 decisions have graded, the leash (gate 11) sizes a
trade at a fixed 5% of the vault, below the probation cap (gate 6) and the loss ladder's (gate 9).

**The band**: the same number of entries as the ungoverned arm at random frames, held as long, priced the same way,
``SEEDS`` seeds; its 5th, 50th and 95th percentiles of total profit.

Profit is in USDT. A record of a few hours is said to be one: the report carries its frames and hours.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np

from daruma_core.chain.pricing import PositionView
from daruma_core.chain.vault import Mandate, PoolConfig, mandate_hash
from daruma_core.costs import decision_gas_units
from daruma_core.deploy.inspect import initial_mandate
from daruma_core.hypotheses.backtest import GAS_PER_SWAP, Point, series, trades
from daruma_core.hypotheses.registry import DECIMALS, HYPOTHESES, Hypothesis
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import (
    Facts,
    Leash,
    PoolFacts,
    Proposal,
    QuoteFacts,
    Simulation,
    SimulationStage,
    VaultFacts,
)
from daruma_core.reference.ticks import tick_for_price
from daruma_core.risk.circuit import BookState, assess

PAPER_NAV = 100
"""The paper vault's value at the start, in whole USDT: the mainnet mandate's daily total."""
PROBATION_TIER_BPS = 5_000
"""The book's size tier until 20 decisions have settled (``Deploy.s.sol``: the book's cold start is 20 at 5,000)."""
CERTIFIED = frozenset({"HSK", "ETH", "BTC"})
"""B12: WHSK, WETH and WBTC pass the token safety check on a mainnet fork (BUILD-STATUS section 14)."""
PROB_BPS = 6_000
"""The probability the rule states with each signal: the least above the mandate's floor of 55% a buy may carry."""
SEEDS = 1_000
DAY_S = 86_400
PAPER = "0x00000000000000000000000000000000000000a0"
"""The paper vault's and paper agent's address: not an account on any chain."""


@dataclass(frozen=True)
class Signal:
    """One entry the rule takes, at a frame, with the frame it exits at."""

    entry: Point
    exit: Point
    frame: dict[str, Any]


@dataclass
class Paper:
    """The paper vault, in the quote token's base units, carried from trade to trade."""

    quote_balance: int
    hwm: int
    day: int = -1
    day_start_nav: int = 0
    day_notional: int = 0
    day_cost: int = 0
    day_trades: int = 0
    last_trade_at: int = 0
    spent: int = 0

    def roll(self, now: int) -> None:
        d = now // DAY_S
        if d != self.day:
            self.day, self.day_start_nav = d, self.quote_balance
            self.day_notional = self.day_cost = self.day_trades = 0


@dataclass(frozen=True)
class Refusal:
    at_ms: int
    gate: int | None
    reason: str


@dataclass(frozen=True)
class Arm:
    trades: int
    profit: Decimal
    """In USDT, net of fees, impact and gas."""
    returns: tuple[Decimal, ...] = field(default=())


@dataclass(frozen=True)
class GridReport:
    hypothesis: str
    threshold_bps: int
    hold_s: int
    signals: int
    ungoverned: Arm
    governed: Arm
    refusals: tuple[Refusal, ...]
    narrowed: int
    prevented_loss: Decimal
    forgone_gain: Decimal
    band: tuple[Decimal, Decimal, Decimal] | None


def _pool(frame: dict[str, Any], world: str) -> dict[str, Any] | None:
    return next((p for p in frame.get("pools", []) if p.get("world") == world), None)


def _reference(frame: dict[str, Any], world: str) -> dict[str, Any]:
    snap: dict[str, Any] = frame.get("references", {}).get(world, {}).get("snapshot", {})
    return snap


def signals(frames: Sequence[dict[str, Any]], h: Hypothesis, threshold_bps: int, hold_s: int) -> list[Signal]:
    """The rule's entries, as ``backtest.trades`` takes them (no overlap; the next entry after the exit)."""
    by_ms = {int(f["atMs"]): f for f in frames if "atMs" in f}
    points = series(frames, h.world, DECIMALS)
    out: list[Signal] = []
    i = 0
    while i < len(points):
        p = points[i]
        if p.gap_bps > -threshold_bps:
            i += 1
            continue
        j = next((k for k in range(i + 1, len(points)) if points[k].at_ms >= p.at_ms + hold_s * 1000), None)
        if j is None:
            break
        out.append(Signal(p, points[j], by_ms[p.at_ms]))
        i = j + 1
    return out


def _profit(s: Signal, amount_in: int) -> Decimal:
    """What buying ``amount_in`` at the entry's quote and selling it at the exit's earns, net of gas, in USDT: the
    20 USDT quote taken pro rata, as ``backtest.trades`` prices a trade."""
    p, q = s.entry, s.exit
    got = Decimal(p.buy_out) * amount_in / p.buy_in
    proceeds = got * Decimal(q.sell_out) / Decimal(q.sell_in) / 10**p.quote_decimals
    spent = Decimal(amount_in) / 10**p.quote_decimals
    gas = Decimal(2 * GAS_PER_SWAP * p.gas_price_wei) / 10**18 * p.hsk_mid
    return Decimal(proceeds - spent - gas)


def paper_mandate(now: int) -> Mandate:
    m = initial_mandate(177)
    return Mandate(**{**m, "expiry": now + 30 * DAY_S})  # type: ignore[arg-type]


def facts_at(s: Signal, h: Hypothesis, paper: Paper, mandate: Mandate) -> Facts:
    """The kernel's facts at the signal's frame, built as the spine builds them from the chain."""
    frame, p = s.frame, s.entry
    pool = _pool(frame, h.world) or {}
    ref = _reference(frame, h.world)
    rp = ref.get("pool", {})
    now = int(frame["atMs"]) // 1000
    a0 = bool(rp.get("asset_is_token0"))
    qd, ad = int(rp.get("quote_decimals", p.quote_decimals)), int(rp.get("asset_decimals", p.asset_decimals))
    ref_tick = tick_for_price(p.world_mid, asset_is_token0=a0, asset_decimals=ad, quote_decimals=qd)
    ref_age = max(0, (int(frame["atMs"]) - int(ref.get("atMs", frame["atMs"]))) // 1000)
    twap = pool.get("twap", {}).get(str(mandate.twap_window))
    config = PoolConfig(
        str(pool.get("pool", "")),
        str(pool.get("asset", "")),
        a0,
        int(pool.get("fee", 0)),
        True,
        False,
        0,
        "0x" + "00" * 32,
    )
    gas_units = int(pool["buy"]["gas"])
    # the whole decision, priced as the spine prices it from the quoter's estimate (daruma_core.costs)
    gas_quote = int(Decimal(decision_gas_units(gas_units) * p.gas_price_wei) / 10**18 * p.hsk_mid * 10**qd)
    nav = paper.quote_balance
    vault = VaultFacts(
        chain_id=177,
        vault=PAPER,
        quote_token=PAPER,
        mandate=mandate,
        mandate_hash_on_chain="0x" + mandate_hash(mandate).hex(),
        paused=False,
        entries_paused=False,
        entries_paused_reason="",
        agent=PAPER,
        agent_expiry=now + 30 * DAY_S,
        agent_budget_quote=10**30,
        agent_spent_quote=paper.spent,
        day=paper.day,
        day_notional=paper.day_notional,
        day_cost=paper.day_cost,
        day_trades=paper.day_trades,
        last_trade_at=paper.last_trade_at,
        day_start_nav=paper.day_start_nav,
        hwm_nav=paper.hwm,
        loss_day=-1,
        ladder_step=0,
        ladder_until=0,
        last_heartbeat=now,
        nav=nav,
        quote_balance=nav,
        asset_balance=0,
        position=PositionView(0, 0, 0, 0, 0),
        size_tier_bps=PROBATION_TIER_BPS,
    )
    one = Decimal(max(paper.hwm, 1))
    state = BookState(
        equity=Decimal(nav) / one,
        peak_equity=Decimal(max(paper.hwm, nav)) / one,
        session_open_equity=Decimal(max(paper.day_start_nav, 1)) / one,
    )
    breaker, _ = assess(state)
    return Facts(
        block_number=int(frame["block"]["number"] if isinstance(frame["block"], dict) else frame["block"]),
        block_hash=str(frame.get("hash", "")),
        now=now,
        snapshot_age_s=0,
        vault=vault,
        pool=PoolFacts(
            config=config,
            twap_tick=None if twap is None else int(twap),
            twap_window=mandate.twap_window,
            spot_tick=int(pool["tick"]),
            spot_sqrt=int(pool["sqrtPriceX96"]),
            liquidity=int(pool["liquidity"]),
            unlocked=True,
            code_unchanged=True,
            token_certified=h.world in CERTIFIED,
            ref_tick=ref_tick,
            ref_fresh=True,
            ref_age_s=ref_age,
        ),
        quote=QuoteFacts(
            amount_out=p.buy_out,
            impact_bps=int(pool["buy"]["impactBps"]),
            sqrt_price_after=int(pool["sqrtPriceX96"]),
            age_s=0,
            gas_units=gas_units,
            gas_price_wei=p.gas_price_wei,
            gas_cost_quote=gas_quote,
        ),
        simulation=Simulation(
            passed=bool(pool["buy"]["ok"]),
            revert=pool["buy"].get("revert"),
            vault_min_out=0,
            stage=SimulationStage.QUOTE,
        ),
        breaker=breaker,
        drawdown=state.total_drawdown,
        engine_halted=None,
        protections=(),
        consecutive_rejections=0,
        leash=Leash(baseline_asset_bps=3_000, tilt_bps=0, downtrend=False),
        predictions=(),
        payoff=Decimal("1.5"),
        owner_approved=None,
    )


def governed(sigs: Sequence[Signal], h: Hypothesis) -> tuple[Arm, tuple[Refusal, ...], int, list[Decimal]]:
    """The same signals through the kernel, against a paper vault carried from trade to trade. Returns the arm, the
    refusals, how many it narrowed, and per signal the profit at the approved size (zero when refused)."""
    if not sigs:
        return Arm(0, Decimal(0)), (), 0, []
    unit = 10 ** sigs[0].entry.quote_decimals
    paper = Paper(quote_balance=PAPER_NAV * unit, hwm=PAPER_NAV * unit)
    mandate = paper_mandate(int(sigs[0].frame["atMs"]) // 1000)
    refusals: list[Refusal] = []
    per: list[Decimal] = []
    narrowed = 0
    for s in sigs:
        now = int(s.frame["atMs"]) // 1000
        paper.roll(now)
        proposal = Proposal(
            pool=str((_pool(s.frame, h.world) or {}).get("pool", "")),
            buy=True,
            amount_in=s.entry.buy_in,
            prob_bps=PROB_BPS,
            edge_bps=int(-s.entry.gap_bps),
            from_model=False,
            reason=f"{h.name}: the pool below the world by {int(-s.entry.gap_bps)} bps",
        )
        r = rule(proposal, facts_at(s, h, paper, mandate))
        if r.approved_amount_in == 0:
            refusals.append(Refusal(s.entry.at_ms, r.binding_gate, r.binding_reason))
            per.append(Decimal(0))
            continue
        if r.approved_amount_in < proposal.amount_in:
            narrowed += 1
        gain = _profit(s, r.approved_amount_in)
        per.append(gain)
        paper.day_notional += r.approved_amount_in
        paper.day_trades += 1
        paper.last_trade_at = now
        paper.spent += r.approved_amount_in
        paper.quote_balance += int(gain * unit)
        paper.hwm = max(paper.hwm, paper.quote_balance)
    taken = [g for g in per if g != 0]
    return Arm(len(taken), sum(per, Decimal(0)), tuple(per)), tuple(refusals), narrowed, per


def band(points: Sequence[Point], n: int, hold_s: int, seeds: int = SEEDS) -> tuple[Decimal, Decimal, Decimal] | None:
    """``n`` entries at random frames, each held ``hold_s``, priced as the rule's trades: the 5th, 50th and 95th
    percentiles of total profit over ``seeds`` seeds (seed i uses ``np.random.default_rng(i)``)."""
    if n == 0 or len(points) < 2:
        return None
    totals: list[float] = []
    for seed in range(seeds):
        rng = np.random.default_rng(seed)
        order = rng.permutation(len(points))
        taken: list[tuple[int, int]] = []
        total = Decimal(0)
        for i in order:
            p = points[int(i)]
            j = next((k for k in range(int(i) + 1, len(points)) if points[k].at_ms >= p.at_ms + hold_s * 1000), None)
            if j is None or any(not (points[j].at_ms < a or p.at_ms > b) for a, b in taken):
                continue
            taken.append((p.at_ms, points[j].at_ms))
            total += _profit(Signal(p, points[j], {}), p.buy_in)
            if len(taken) == n:
                break
        if len(taken) == n:
            totals.append(float(total))
    if not totals:
        return None
    q = np.percentile(totals, [5, 50, 95])
    return Decimal(str(round(q[0], 6))), Decimal(str(round(q[1], 6))), Decimal(str(round(q[2], 6)))


def grid_report(
    frames: Sequence[dict[str, Any]], h: Hypothesis, threshold_bps: int, hold_s: int, seeds: int = SEEDS
) -> GridReport:
    sigs = signals(frames, h, threshold_bps, hold_s)
    points = series(frames, h.world, DECIMALS)
    raw = trades(points, threshold_bps, hold_s)
    assert len(raw) == len(sigs), "the ungoverned arm is the registered rule's backtest, signal for signal"
    full = [_profit(s, s.entry.buy_in) for s in sigs]
    ungoverned = Arm(len(sigs), sum(full, Decimal(0)), tuple(full))
    arm, refusals, narrowed, per = governed(sigs, h)
    prevented = sum((max(Decimal(0), g - u) for g, u in zip(per, full, strict=True)), Decimal(0))
    forgone = sum((max(Decimal(0), u - g) for g, u in zip(per, full, strict=True)), Decimal(0))
    return GridReport(
        h.name,
        threshold_bps,
        hold_s,
        len(sigs),
        ungoverned,
        arm,
        refusals,
        narrowed,
        prevented,
        forgone,
        band(points, len(sigs), hold_s, seeds),
    )


def data_hash(files: Iterable[Path]) -> str:
    d = hashlib.sha256()
    for f in sorted(files):
        d.update(f.name.encode())
        d.update(hashlib.sha256(f.read_bytes()).digest())
    return d.hexdigest()


def report(frames: Sequence[dict[str, Any]], seeds: int = SEEDS) -> list[GridReport]:
    return [grid_report(frames, h, t, hold, seeds) for h in HYPOTHESES for t, hold in h.grid]


def plain(r: GridReport) -> dict[str, Any]:
    """The report as the app reads it: every number a decimal string."""
    gates: dict[str, int] = {}
    for x in r.refusals:
        k = "none" if x.gate is None else str(x.gate)
        gates[k] = gates.get(k, 0) + 1
    return {
        "hypothesis": r.hypothesis,
        "thresholdBps": r.threshold_bps,
        "holdS": r.hold_s,
        "signals": r.signals,
        "ungoverned": {"trades": r.ungoverned.trades, "profit": str(r.ungoverned.profit.quantize(Decimal("0.000001")))},
        "governed": {
            "trades": r.governed.trades,
            "profit": str(r.governed.profit.quantize(Decimal("0.000001"))),
            "narrowed": r.narrowed,
            "refusedBy": gates,
            "refusals": [{"atMs": x.at_ms, "gate": x.gate, "reason": x.reason} for x in r.refusals[:5]],
        },
        "preventedLoss": str(r.prevented_loss.quantize(Decimal("0.000001"))),
        "forgoneGain": str(r.forgone_gain.quantize(Decimal("0.000001"))),
        "band": None if r.band is None else [str(x) for x in r.band],
    }


__all__ = [
    "Arm",
    "GridReport",
    "Paper",
    "Signal",
    "band",
    "data_hash",
    "facts_at",
    "governed",
    "grid_report",
    "plain",
    "report",
    "signals",
]
