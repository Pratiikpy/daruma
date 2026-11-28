"""An order book and the arithmetic a trade needs: the mid, the touch, and the cost of a size walked level by level.

Copied from ARGUS (``market/depth.py``: ``Level``, ``Sweep``, ``OrderBook``, ``_levels``) with its tests; the Bitget
fetchers stay behind, because Daruma reads its own venues (``reference/venues.py``). One change: prices and sizes are
parsed from the venues' decimal strings here (``_dec``), which ARGUS took from its Bitget client.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any


def _dec(value: Any) -> Decimal:
    """A venue's number, from its string form: exact, never through a float."""
    try:
        d = Decimal(str(value))
    except InvalidOperation as error:
        raise DepthError(f"{value!r} is not a number") from error
    if not d.is_finite():
        raise DepthError(f"{value!r} is not a finite number")
    return d


class DepthError(RuntimeError):
    """Raised rather than returning a book that cannot be priced."""


@dataclass(frozen=True, slots=True)
class Level:
    """One price level: what is quoted, and how much of it."""

    price: Decimal
    quantity: Decimal

    @property
    def notional(self) -> Decimal:
        return self.price * self.quantity


@dataclass(frozen=True, slots=True)
class Sweep:
    """The result of taking a given notional from one side of the book."""

    side: str
    requested_notional: Decimal
    filled_notional: Decimal
    average_price: Decimal
    levels_consumed: int
    slippage_bps: Decimal
    """Volume-weighted execution price against the mid, in basis points. Always positive: it is a
    cost whichever side you take."""

    complete: bool
    """False when the visible book could not absorb the size. A partial sweep's slippage describes
    the part that filled and says nothing about the rest, which is the honest report."""

    def as_dict(self) -> dict[str, Any]:
        return {
            "side": self.side,
            "requested_notional": str(self.requested_notional),
            "filled_notional": str(self.filled_notional.quantize(Decimal("0.01"))),
            "average_price": str(self.average_price.quantize(Decimal("0.0001"))),
            "levels_consumed": self.levels_consumed,
            "slippage_bps": float(round(self.slippage_bps, 4)),
            "complete": self.complete,
        }


@dataclass(frozen=True, slots=True)
class OrderBook:
    """One snapshot, with the arithmetic a trade needs and nothing it does not."""

    symbol: str
    fetched_at: datetime
    bids: tuple[Level, ...]
    """Descending by price: ``bids[0]`` is the best bid."""

    asks: tuple[Level, ...]
    """Ascending by price: ``asks[0]`` is the best ask."""

    def __post_init__(self) -> None:
        if not self.bids or not self.asks:
            raise DepthError(f"{self.symbol} returned a one-sided book; it cannot be priced")
        if self.asks[0].price <= self.bids[0].price:
            raise DepthError(
                f"{self.symbol} is crossed: best bid {self.bids[0].price} >= best ask "
                f"{self.asks[0].price}. A crossed book is a feed error, not an arbitrage"
            )

    @property
    def mid(self) -> Decimal:
        return (self.bids[0].price + self.asks[0].price) / 2

    @property
    def spread_bps(self) -> Decimal:
        """The quoted touch. The number every venue reports and no trade of size pays."""
        return (self.asks[0].price - self.bids[0].price) / self.mid * Decimal("10000")

    def side(self, direction: str) -> tuple[Level, ...]:
        """``BUY`` takes the asks; ``SELL`` hits the bids. Getting this backwards would report the
        cost of the trade you did not do, so it is one function rather than a comparison at each
        call site."""
        if direction.upper() == "BUY":
            return self.asks
        if direction.upper() == "SELL":
            return self.bids
        raise DepthError(f"side must be BUY or SELL, not {direction!r}")

    def sweep(self, notional: Decimal, *, direction: str = "BUY") -> Sweep:
        """Walk the book for ``notional`` and report what it would cost.

        Level by level rather than by a depth-weighted approximation: the approximation is exact
        only when the size fits inside one level, which is the case this measurement exists to stop
        assuming.
        """
        if notional <= 0:
            raise DepthError("a sweep needs a positive notional")
        levels = self.side(direction)
        remaining = notional
        spent = Decimal("0")
        quantity = Decimal("0")
        consumed = 0
        for level in levels:
            if remaining <= 0:
                break
            take_notional = min(remaining, level.notional)
            take_qty = take_notional / level.price
            spent += take_qty * level.price
            quantity += take_qty
            remaining -= take_notional
            consumed += 1
        if quantity <= 0:
            raise DepthError(f"{self.symbol} has no quoted size on the {direction} side")
        average = spent / quantity
        mid = self.mid
        # Positive whichever way the trade goes: buying above the mid and selling below it are both
        # costs, and signing them differently would let a sell look like a credit.
        slippage = abs(average - mid) / mid * Decimal("10000")
        return Sweep(
            side=direction.upper(),
            requested_notional=notional,
            filled_notional=spent,
            average_price=average,
            levels_consumed=consumed,
            slippage_bps=slippage,
            complete=remaining <= 0,
        )

    def executable_within(self, budget_bps: Decimal, *, direction: str = "BUY") -> Decimal:
        """Largest notional whose sweep slippage stays inside ``budget_bps``.

        Computed by accumulating levels rather than by bisection on :meth:`sweep`, so the answer is
        exact at a level boundary instead of converged-to. The honest inverse of "what does my size
        cost": what size will this book carry at a price I am willing to pay.
        """
        if budget_bps <= 0:
            raise DepthError("the slippage budget must be positive")
        mid = self.mid
        levels = self.side(direction)
        spent = Decimal("0")
        quantity = Decimal("0")
        best = Decimal("0")
        for level in levels:
            spent += level.notional
            quantity += level.quantity
            if quantity <= 0:
                continue
            slippage = abs(spent / quantity - mid) / mid * Decimal("10000")
            if slippage > budget_bps:
                break
            best = spent
        return best

    def imbalance(self, levels: int = 10) -> Decimal:
        """Resting bid notional as a share of both sides, over the top ``levels``.

        0.5 is balanced. Reported, never traded on: order-book imbalance predicts the next tick in
        the literature and the next tick is not a horizon this desk operates at. It is here so a
        reader can see whether a measured slippage came from a book that was already lopsided.
        """
        bid = sum((level.notional for level in self.bids[:levels]), Decimal("0"))
        ask = sum((level.notional for level in self.asks[:levels]), Decimal("0"))
        total = bid + ask
        return Decimal("0.5") if total <= 0 else bid / total

    def as_dict(self) -> dict[str, Any]:
        return {
            "symbol": self.symbol,
            "fetched_at": self.fetched_at.isoformat(),
            "mid": str(self.mid.quantize(Decimal("0.0001"))),
            "spread_bps": float(round(self.spread_bps, 4)),
            "bid_levels": len(self.bids),
            "ask_levels": len(self.asks),
            "imbalance": float(round(self.imbalance(), 4)),
        }


def _levels(rows: Any, *, descending: bool) -> tuple[Level, ...]:
    """Bitget returns ``[[price, size], ...]``. Sorted here rather than trusted.

    The endpoint documents no ordering guarantee, and every calculation in this module assumes the
    touch is at index zero. Sorting costs nothing at 200 levels and removes a silent dependency on
    an undocumented property of somebody else's feed.
    """
    out: list[Level] = []
    for row in rows or []:
        if not isinstance(row, (list, tuple)) or len(row) < 2:
            continue
        price, quantity = _dec(row[0]), _dec(row[1])
        if price > 0 and quantity > 0:
            out.append(Level(price=price, quantity=quantity))
    return tuple(sorted(out, key=lambda level: level.price, reverse=descending))
