"""The vault's price arithmetic, in exact integers, ported line for line.

Sources: ``contracts/src/libraries/VaultPricing.sol`` (conversions, floors, the impact price limit, the exit rules)
and v4-core's ``TickMath.getSqrtPriceAtTick`` and ``FullMath.mulDiv``, which the vault links. Python integers do not
overflow, so ``mulDiv`` is a plain floor division of the full product, which is what ``FullMath.mulDiv`` computes for
every input it does not revert on. The kernel and the minter use these functions so that the floors and caps they
compute are the vault's own, to the unit; ``tests/test_pricing.py`` checks every function against the Solidity
library on the vectors in ``contracts/test/vectors/pricing.json``, which ``forge test`` checks too.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import IntEnum

BPS = 10_000
FEE_UNIT = 1_000_000
UNIT = 10**18
MIN_TICK = -887_272
MAX_TICK = 887_272
MAX_UINT256 = 2**256 - 1
MAX_UINT128 = 2**128 - 1

_TICK_FACTORS: tuple[tuple[int, int], ...] = (
    (0x2, 0xFFF97272373D413259A46990580E213A),
    (0x4, 0xFFF2E50F5F656932EF12357CF3C7FDCC),
    (0x8, 0xFFE5CACA7E10E4E61C3624EAA0941CD0),
    (0x10, 0xFFCB9843D60F6159C9DB58835C926644),
    (0x20, 0xFF973B41FA98C081472E6896DFB254C0),
    (0x40, 0xFF2EA16466C96A3843EC78B326B52861),
    (0x80, 0xFE5DEE046A99A2A811C461F1969C3053),
    (0x100, 0xFCBE86C7900A88AEDCFFC83B479AA3A4),
    (0x200, 0xF987A7253AC413176F2B074CF7815E54),
    (0x400, 0xF3392B0822B70005940C7A398E4B70F3),
    (0x800, 0xE7159475A2C29B7443B29C7FA6E889D9),
    (0x1000, 0xD097F3BDFD2022B8845AD8F792AA5825),
    (0x2000, 0xA9F746462D870FDF8A65DC1F90E061E5),
    (0x4000, 0x70D869A156D2A1B890BB3DF62BAF32F7),
    (0x8000, 0x31BE135F97D08FD981231505542FCFA6),
    (0x10000, 0x9AA508B5B7A84E1C677DE54F3E99BC9),
    (0x20000, 0x5D6AF8DEDB81196699C329225EE604),
    (0x40000, 0x2216E584F5FA1EA926041BEDFE98),
    (0x80000, 0x48A170391F7DC42444E8FA2),
)


class InvalidTick(ValueError):
    """A tick outside v4-core's range: the Solidity function reverts with ``InvalidTick``."""


def mul_div(a: int, b: int, denominator: int) -> int:
    """``FullMath.mulDiv``: floor(a * b / denominator). Reverts in Solidity, raises here, on a zero denominator or a
    result that does not fit 256 bits."""
    if denominator == 0:
        raise ZeroDivisionError("mulDiv by zero")
    result = a * b // denominator
    if result > MAX_UINT256:
        raise OverflowError("mulDiv result exceeds 256 bits")
    return result


def sqrt_price_at_tick(tick: int) -> int:
    """``TickMath.getSqrtPriceAtTick``: sqrt(1.0001 ** tick) as a Q64.96 number, bit for bit."""
    abs_tick = -tick if tick < 0 else tick
    if abs_tick > MAX_TICK:
        raise InvalidTick(tick)
    price = 0xFFFCB933BD6FAD37AA2D162D1A594001 if abs_tick & 0x1 else 1 << 128
    for bit, factor in _TICK_FACTORS:
        if abs_tick & bit:
            price = (price * factor) >> 128
    if tick > 0:
        price = MAX_UINT256 // price
    return (price + (1 << 32) - 1) >> 32


def convert(amount: int, sqrt_p: int, from_token0: bool) -> int:
    """``VaultPricing.convert``: ``amount`` of one side of a pool in units of the other, at ``sqrt_p``."""
    if sqrt_p <= MAX_UINT128:
        ratio_x192 = sqrt_p * sqrt_p
        if from_token0:
            return mul_div(ratio_x192, amount, 1 << 192)
        return mul_div(1 << 192, amount, ratio_x192)
    ratio_x128 = mul_div(sqrt_p, sqrt_p, 1 << 64)
    if from_token0:
        return mul_div(ratio_x128, amount, 1 << 128)
    return mul_div(1 << 128, amount, ratio_x128)


def value_at_tick(asset_is_token0: bool, tick: int, amount: int) -> int:
    """The quote-token value of ``amount`` of the asset at ``tick``."""
    return convert(amount, sqrt_price_at_tick(tick), asset_is_token0)


def asset_for_quote(asset_is_token0: bool, tick: int, quote_amount: int) -> int:
    """The asset bought for ``quote_amount`` at ``tick``."""
    return convert(quote_amount, sqrt_price_at_tick(tick), not asset_is_token0)


def trade_floor(
    *,
    asset_is_token0: bool,
    fee: int,
    buy: bool,
    amount_in: int,
    agent_min_out: int,
    twap_tick: int,
    max_slippage_bps: int,
    ref_fresh: bool,
    ref_tick: int,
    max_ref_dev_bps: int,
) -> int:
    """``VaultPricing.tradeFloor``: the strictest of the TWAP floor, the agent's floor and the reference floor."""

    def expected(tick: int) -> int:
        if buy:
            return asset_for_quote(asset_is_token0, tick, amount_in)
        return value_at_tick(asset_is_token0, tick, amount_in)

    min_out = mul_div(expected(twap_tick), (FEE_UNIT - fee) * (BPS - max_slippage_bps), FEE_UNIT * BPS)
    min_out = max(min_out, agent_min_out)
    if ref_fresh:
        ref_floor = mul_div(expected(ref_tick), (FEE_UNIT - fee) * (BPS - max_ref_dev_bps), FEE_UNIT * BPS)
        min_out = max(min_out, ref_floor)
    return min_out


def exit_floor(asset_is_token0: bool, fee: int, anchor_tick: int, sold: int, exit_slip_bps: int) -> int:
    """``VaultPricing.exitFloor``: the least a stop may receive for ``sold`` of the asset."""
    at_anchor = value_at_tick(asset_is_token0, anchor_tick, sold)
    return mul_div(at_anchor, (FEE_UNIT - fee) * (BPS - exit_slip_bps), FEE_UNIT * BPS)


def price_limit(asset_is_token0: bool, buy: bool, twap_tick: int, impact_bps: int) -> int:
    """``VaultPricing.priceLimit``: the square-root price a trade may not move the pool past."""
    zero_for_one = (not asset_is_token0) if buy else asset_is_token0
    limit = twap_tick - impact_bps if zero_for_one else twap_tick + impact_bps
    limit = max(MIN_TICK + 1, min(MAX_TICK - 1, limit))
    return sqrt_price_at_tick(limit)


class StopReason(IntEnum):
    """``MandateVault.StopReason``, in the contract's order."""

    NONE = 0
    STOP_LOSS = 1
    TRAILING = 2
    TIME = 3
    TAKE_PROFIT = 4
    DEAD_MAN = 5
    HALT = 6


@dataclass(frozen=True)
class ExitRules:
    """The mandate fields ``stopReason`` reads."""

    stop_loss_bps: int
    trailing_bps: int
    max_holding: int
    take_profit_bps: int
    heartbeat_timeout: int
    close_on_halt: bool


@dataclass(frozen=True)
class PositionView:
    """``MandateVault.Position``."""

    qty: int
    cost_quote: int
    peak_per_unit: int
    opened_at: int
    reentry_after: int


def stop_reason(
    rules: ExitRules,
    position: PositionView,
    *,
    asset_is_token0: bool,
    twap_tick: int,
    spot_sqrt: int,
    ladder_step: int,
    agent: str,
    last_heartbeat: int,
    now: int,
) -> StopReason:
    """``VaultPricing.stopReason``: which exit rule, if any, the position has reached at ``now``."""
    if ladder_step == 3 and rules.close_on_halt:
        return StopReason.HALT
    no_agent = int(agent, 16) == 0
    if (
        rules.heartbeat_timeout != 0
        and not no_agent
        and last_heartbeat != 0
        and now > last_heartbeat + rules.heartbeat_timeout
    ):
        return StopReason.DEAD_MAN
    if rules.max_holding != 0 and now > position.opened_at + rules.max_holding:
        return StopReason.TIME
    at_twap = value_at_tick(asset_is_token0, twap_tick, position.qty)
    at_spot = convert(position.qty, spot_sqrt, asset_is_token0)
    low = min(at_twap, at_spot)
    high = max(at_twap, at_spot)
    if rules.stop_loss_bps != 0 and high <= mul_div(position.cost_quote, BPS - rules.stop_loss_bps, BPS):
        return StopReason.STOP_LOSS
    if rules.trailing_bps != 0 and position.peak_per_unit != 0:
        peak_value = mul_div(position.peak_per_unit, position.qty, UNIT)
        if high <= mul_div(peak_value, BPS - rules.trailing_bps, BPS):
            return StopReason.TRAILING
    if rules.take_profit_bps != 0 and low >= mul_div(position.cost_quote, BPS + rules.take_profit_bps, BPS):
        return StopReason.TAKE_PROFIT
    return StopReason.NONE
