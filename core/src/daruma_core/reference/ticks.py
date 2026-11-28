"""A world price as a pool tick, exactly, and a tick as a price.

A pool's tick ``t`` means ``1.0001 ** t`` units of token1 per unit of token0, in base units. For WHSK (token0, 18
decimals) against USDT (token1, 6 decimals), a price of ``p`` USDT per HSK is ``p * 10**(6 - 18)`` in base units.

``tick_for_price`` returns the tick whose asset price is the highest not above ``p``, in asset terms, for either token
order: the world price is never written above what the venues said. It is found with ``sqrt_price_at_tick`` (the
vault's own arithmetic) and exact rational comparison; the starting guess comes from exact logarithms of the
numerator and denominator, so no float under- or overflows. A price outside what the pool's ticks can express is an
error, never a clamped tick that misstates it.
"""

from __future__ import annotations

from decimal import Decimal
from fractions import Fraction

from daruma_core.chain.pricing import MAX_TICK, MIN_TICK, sqrt_price_at_tick

_LN_BASE = Decimal("1.0001").ln()


def _ratio_at(tick: int) -> Fraction:
    s = sqrt_price_at_tick(tick)
    return Fraction(s * s, 1 << 192)


def _asset_price(tick: int, a0: bool, scale: Fraction) -> Fraction:
    r = _ratio_at(tick)
    return (r if a0 else 1 / r) / scale


def tick_for_price(usdt_per_asset: Decimal, *, asset_is_token0: bool, asset_decimals: int, quote_decimals: int) -> int:
    """The tick with the highest asset price not above ``usdt_per_asset``."""
    if not usdt_per_asset.is_finite() or usdt_per_asset <= 0:
        raise ValueError("a price is a positive finite number")
    p = Fraction(usdt_per_asset)
    scale = Fraction(10) ** (quote_decimals - asset_decimals)
    raw = p * scale if asset_is_token0 else 1 / (p * scale)
    if not _ratio_at(MIN_TICK) <= raw <= _ratio_at(MAX_TICK):
        raise ValueError(f"{usdt_per_asset} USDT is outside the prices a pool's ticks can express")
    ln = (Decimal(raw.numerator).ln() - Decimal(raw.denominator).ln()) / _LN_BASE
    t = max(MIN_TICK, min(MAX_TICK, int(ln.to_integral_value())))
    # walk to the edge: asset price at t not above p, and the next tick toward higher asset prices above p
    up = 1 if asset_is_token0 else -1
    while _asset_price(t, asset_is_token0, scale) > p:
        if not MIN_TICK <= t - up <= MAX_TICK:
            raise ValueError(f"{usdt_per_asset} USDT is below the lowest price a pool's ticks can express")
        t -= up
    while MIN_TICK <= t + up <= MAX_TICK and _asset_price(t + up, asset_is_token0, scale) <= p:
        t += up
    return t


def price_for_tick(tick: int, *, asset_is_token0: bool, asset_decimals: int, quote_decimals: int) -> Decimal:
    """Whole USDT per whole asset at a tick."""
    value = _asset_price(tick, asset_is_token0, Fraction(10) ** (quote_decimals - asset_decimals))
    return Decimal(value.numerator) / Decimal(value.denominator)
