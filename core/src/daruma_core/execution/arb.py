"""Exact arbitrage sizing across two venues (PRD T10): buy the asset where it is cheap, sell it where it is dear, at the
size where the profit is greatest, found by walking both venues with their own exact math.

The idea is ARGUS's executable-arbitrage walk (``repos/argus-bitget/argus/src/argus/research/executable_arb.py``):
measure at the executable touch, never mid to mid, and take the prefix of the walk on which the marginal profit is still
positive. On order books that is a merged walk over levels. On AMMs each venue's output is a concave function of its
input (V2: ``x·y = k`` with its fee; V3: tick by tick, ``chain/v3.py``), so the round trip's profit
``p(x) = sell(buy(x)) - x`` rises to one peak and falls. The peak is found on the exact integer functions: bracketed by
doubling, narrowed while the bracket is wide, then every unit of the last window is evaluated, so the answer is the true
integer optimum of what the two contracts would pay, not of a smooth approximation. Gas is a fixed cost per
arbitrage; caps (the money available, a venue's depth for a flash loan) cut the size.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

Out = Callable[[int], int]
"""A venue's output for an input amount: exact, in the token's own units."""

LAST_WINDOW = 2_048
"""Every integer size in the final window is evaluated: wide enough to swallow any rounding plateau of either venue."""


@dataclass(frozen=True)
class Plan:
    buy_venue: str
    sell_venue: str
    amount_in: int
    """Quote token spent on the buy leg."""
    asset: int
    """Asset received on the buy leg and sold on the sell leg."""
    amount_back: int
    """Quote token received on the sell leg."""
    gross: int
    """``amount_back - amount_in``, before gas."""
    gas: int
    """Gas, in quote units."""
    net: int
    capped: bool
    """True when a cap, not the peak, set the size: the most profitable size without the cap lies beyond it."""


def profit(buy: Out, sell: Out, x: int) -> int:
    """The round trip's gross profit at input ``x``."""
    if x <= 0:
        return 0
    y = buy(x)
    return sell(y) - x if y > 0 else -x


def peak(buy: Out, sell: Out, cap: int) -> tuple[int, int]:
    """The integer ``x`` in ``[0, cap]`` with the greatest round-trip profit, and that profit.

    A geometric grid from ``cap`` down to one unit finds the best order of magnitude, so neither venue's rounding at a
    few units can hide a real gap; the profit is unimodal, so the peak lies between that point's two grid neighbours;
    the bracket is narrowed while wide, then every integer of the last window is evaluated."""
    if cap <= 0:
        return 0, 0
    grid = sorted({max(1, cap >> k) for k in range(cap.bit_length() + 1)})
    gains = [profit(buy, sell, x) for x in grid]
    k = max(range(len(grid)), key=lambda i: gains[i])
    if gains[k] <= 0:
        return 0, 0
    lo = grid[k - 1] if k > 0 else 0
    hi = grid[k + 1] if k + 1 < len(grid) else cap
    while hi - lo > LAST_WINDOW:
        m1 = lo + (hi - lo) // 3
        m2 = hi - (hi - lo) // 3
        if profit(buy, sell, m1) < profit(buy, sell, m2):
            lo = m1
        else:
            hi = m2
    best_x, best_p = 0, 0
    for x in range(lo, hi + 1):
        g = profit(buy, sell, x)
        if g > best_p:
            best_x, best_p = x, g
    return best_x, best_p


def size(
    buy_venue: str,
    buy: Out,
    sell_venue: str,
    sell: Out,
    *,
    gas_quote: int,
    max_in: int,
) -> Plan | None:
    """The most profitable arbitrage buying on one venue and selling on the other, or None when none clears gas.

    ``gas_quote`` is the whole transaction's gas in quote units; ``max_in`` the most quote the arbitrage may use (the
    money available, or what a flash loan can lend)."""
    x, gross = peak(buy, sell, max_in)
    if x == 0 or gross <= gas_quote:
        return None
    asset = buy(x)
    # the cap set the size when the peak without it lies beyond it (rounding may leave the best size a little under)
    capped = peak(buy, sell, 2 * max_in)[0] > max_in
    return Plan(buy_venue, sell_venue, x, asset, sell(asset), gross, gas_quote, gross - gas_quote, capped)


def best(venues: dict[str, tuple[Out, Out]], *, gas_quote: int, max_in: int) -> Plan | None:
    """Every ordered pair of venues, each given as (quote → asset, asset → quote): the most profitable plan, if any."""
    plans = [
        p
        for a, (buy, _) in venues.items()
        for b, (_, sell) in venues.items()
        if a != b and (p := size(a, buy, b, sell, gas_quote=gas_quote, max_in=max_in)) is not None
    ]
    return max(plans, key=lambda p: p.net, default=None)
