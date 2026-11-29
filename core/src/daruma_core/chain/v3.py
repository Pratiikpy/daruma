"""Uniswap V3 swap math, exact, for HSKSwap's pools (PRD T10): the output of a swap of any size, tick by tick, without
asking the chain, so the arbitrage can be sized by walking both venues.

Ported from Uniswap's ``v3-sdk`` (MIT; ``utils/fullMath.ts``, ``sqrtPriceMath.ts``, ``swapMath.ts``, ``tickMath.ts``,
``v3swap.ts``), which replicates the pool contract's own arithmetic; credited in the README. Python integers are exact,
so the 256-bit wrap the SDK reproduces is reproduced here too where it changes a branch. The tick search replicates
``TickBitmap.nextInitializedTickWithinOneWord`` from the pool's bitmap words, read at one block
(``read_pool``). Checked to the wei against HSKSwap's QuoterV2 at the same block (``tests/test_v3.py``).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from daruma_core.chain.multicall import Call, multicall
from daruma_core.chain.reader import Block, Rpc

Q32 = 1 << 32
Q96 = 1 << 96
MAX_UINT256 = (1 << 256) - 1
MAX_UINT160 = (1 << 160) - 1
MIN_TICK = -887_272
MAX_TICK = 887_272
MIN_SQRT_RATIO = 4_295_128_739
MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342
FEE_DENOMINATOR = 1_000_000

_RATIO_STEPS = (
    0xFFF97272373D413259A46990580E213A, 0xFFF2E50F5F656932EF12357CF3C7FDCC, 0xFFE5CACA7E10E4E61C3624EAA0941CD0,
    0xFFCB9843D60F6159C9DB58835C926644, 0xFF973B41FA98C081472E6896DFB254C0, 0xFF2EA16466C96A3843EC78B326B52861,
    0xFE5DEE046A99A2A811C461F1969C3053, 0xFCBE86C7900A88AEDCFFC83B479AA3A4, 0xF987A7253AC413176F2B074CF7815E54,
    0xF3392B0822B70005940C7A398E4B70F3, 0xE7159475A2C29B7443B29C7FA6E889D9, 0xD097F3BDFD2022B8845AD8F792AA5825,
    0xA9F746462D870FDF8A65DC1F90E061E5, 0x70D869A156D2A1B890BB3DF62BAF32F7, 0x31BE135F97D08FD981231505542FCFA6,
    0x9AA508B5B7A84E1C677DE54F3E99BC9, 0x5D6AF8DEDB81196699C329225EE604, 0x2216E584F5FA1EA926041BEDFE98,
    0x48A170391F7DC42444E8FA2,
)  # fmt: skip


def sqrt_ratio_at_tick(tick: int) -> int:
    """``TickMath.getSqrtRatioAtTick``."""
    if not MIN_TICK <= tick <= MAX_TICK:
        raise ValueError(f"tick {tick} is out of range")
    a = abs(tick)
    ratio = 0xFFFCB933BD6FAD37AA2D162D1A594001 if a & 1 else 1 << 128
    for bit, step in enumerate(_RATIO_STEPS, start=1):
        if a & (1 << bit):
            ratio = (ratio * step) >> 128
    if tick > 0:
        ratio = MAX_UINT256 // ratio
    return ratio // Q32 + (1 if ratio % Q32 else 0)


def tick_at_sqrt_ratio(sqrt_price: int) -> int:
    """``TickMath.getTickAtSqrtRatio``: the greatest tick whose ratio is at most ``sqrt_price``."""
    if not MIN_SQRT_RATIO <= sqrt_price < MAX_SQRT_RATIO:
        raise ValueError("sqrt price out of range")
    lo, hi = MIN_TICK, MAX_TICK
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if sqrt_ratio_at_tick(mid) <= sqrt_price:
            lo = mid
        else:
            hi = mid - 1
    return lo


def _mul_div_up(a: int, b: int, d: int) -> int:
    return -((-a * b) // d)


def amount0_delta(a: int, b: int, liquidity: int, round_up: bool) -> int:
    if a > b:
        a, b = b, a
    n1, n2 = liquidity << 96, b - a
    if round_up:
        return _mul_div_up(_mul_div_up(n1, n2, b), 1, a)
    return n1 * n2 // b // a


def amount1_delta(a: int, b: int, liquidity: int, round_up: bool) -> int:
    if a > b:
        a, b = b, a
    return _mul_div_up(liquidity, b - a, Q96) if round_up else liquidity * (b - a) // Q96


def _next_from_amount0_up(sqrt_p: int, liquidity: int, amount: int, add: bool) -> int:
    if amount == 0:
        return sqrt_p
    n1 = liquidity << 96
    product = (amount * sqrt_p) & MAX_UINT256
    if add:
        if product // amount == sqrt_p:
            denominator = (n1 + product) & MAX_UINT256
            if denominator >= n1:
                return _mul_div_up(n1, sqrt_p, denominator)
        return _mul_div_up(n1, 1, n1 // sqrt_p + amount)
    if product // amount != sqrt_p or n1 <= product:
        raise ArithmeticError("the output exceeds the pool's token0")
    return _mul_div_up(n1, sqrt_p, n1 - product)


def _next_from_amount1_down(sqrt_p: int, liquidity: int, amount: int, add: bool) -> int:
    if add:
        quotient = (amount << 96) // liquidity if amount <= MAX_UINT160 else amount * Q96 // liquidity
        return sqrt_p + quotient
    quotient = _mul_div_up(amount, Q96, liquidity)
    if sqrt_p <= quotient:
        raise ArithmeticError("the output exceeds the pool's token1")
    return sqrt_p - quotient


def next_sqrt_from_input(sqrt_p: int, liquidity: int, amount_in: int, zero_for_one: bool) -> int:
    if sqrt_p <= 0 or liquidity <= 0:
        raise ValueError("no price or no liquidity")
    if zero_for_one:
        return _next_from_amount0_up(sqrt_p, liquidity, amount_in, True)
    return _next_from_amount1_down(sqrt_p, liquidity, amount_in, True)


def compute_swap_step(current: int, target: int, liquidity: int, remaining: int, fee: int) -> tuple[int, int, int, int]:
    """``SwapMath.computeSwapStep`` for an exact input (``remaining`` > 0): next price, in, out, fee."""
    zero_for_one = current >= target
    less_fee = remaining * (FEE_DENOMINATOR - fee) // FEE_DENOMINATOR
    amount_in = (amount0_delta(target, current, liquidity, True) if zero_for_one
                 else amount1_delta(current, target, liquidity, True))  # fmt: skip
    nxt = target if less_fee >= amount_in else next_sqrt_from_input(current, liquidity, less_fee, zero_for_one)
    reached = nxt == target
    if zero_for_one:
        if not reached:
            amount_in = amount0_delta(nxt, current, liquidity, True)
        amount_out = amount1_delta(nxt, current, liquidity, False)
    else:
        if not reached:
            amount_in = amount1_delta(current, nxt, liquidity, True)
        amount_out = amount0_delta(current, nxt, liquidity, False)
    fee_amount = remaining - amount_in if not reached else _mul_div_up(amount_in, fee, FEE_DENOMINATOR - fee)
    return nxt, amount_in, amount_out, fee_amount


@dataclass(frozen=True)
class Swap:
    amount_out: int
    sqrt_price_after: int
    tick_after: int
    ticks_crossed: int


class MissingWord(LookupError):
    """The swap reached a bitmap word that was not read; the caller reads it and swaps again."""

    def __init__(self, word: int) -> None:
        super().__init__(f"tick bitmap word {word} was not read")
        self.word = word


@dataclass
class Pool:
    """A V3 pool's state at one block, with the bitmap words and initialized ticks read so far."""

    address: str
    token0: str
    token1: str
    fee: int
    spacing: int
    sqrt_price: int
    tick: int
    liquidity: int
    block: Block
    words: dict[int, int] = field(default_factory=dict)
    liquidity_net: dict[int, int] = field(default_factory=dict)

    def _next_initialized(self, tick: int, lte: bool) -> tuple[int, bool]:
        """``TickBitmap.nextInitializedTickWithinOneWord``."""
        # floor division rounds toward negative infinity, as the contract's `compressed--` for a negative tick does
        compressed = tick // self.spacing
        if lte:
            word, bit = compressed >> 8, compressed % 256
            if word not in self.words:
                raise MissingWord(word)
            masked = self.words[word] & ((1 << bit) - 1 + (1 << bit))
            if masked:
                return (compressed - (bit - masked.bit_length() + 1)) * self.spacing, True
            return (compressed - bit) * self.spacing, False
        compressed += 1
        word, bit = compressed >> 8, compressed % 256
        if word not in self.words:
            raise MissingWord(word)
        masked = self.words[word] & ~((1 << bit) - 1)
        if masked:
            lsb = (masked & -masked).bit_length() - 1
            return (compressed + (lsb - bit)) * self.spacing, True
        return (compressed + (255 - bit)) * self.spacing, False

    def swap(self, amount_in: int, zero_for_one: bool) -> Swap:
        """An exact-input swap with no price limit, as the pool computes it: the output, where the price ends, and how
        many initialized ticks it crossed (what QuoterV2 reports beside the output)."""
        limit = MIN_SQRT_RATIO + 1 if zero_for_one else MAX_SQRT_RATIO - 1
        remaining, out, crossed = amount_in, 0, 0
        sqrt_p, tick, liquidity = self.sqrt_price, self.tick, self.liquidity
        while remaining > 0 and sqrt_p != limit:
            start = sqrt_p
            nxt_tick, initialized = self._next_initialized(tick, zero_for_one)
            nxt_tick = max(MIN_TICK, min(MAX_TICK, nxt_tick))
            nxt_price = sqrt_ratio_at_tick(nxt_tick)
            target = limit if (nxt_price < limit if zero_for_one else nxt_price > limit) else nxt_price
            sqrt_p, step_in, step_out, step_fee = compute_swap_step(sqrt_p, target, liquidity, remaining, self.fee)
            remaining -= step_in + step_fee
            out += step_out
            if sqrt_p == nxt_price:
                if initialized:
                    net = self.liquidity_net[nxt_tick]
                    liquidity += -net if zero_for_one else net
                    crossed += 1
                tick = nxt_tick - 1 if zero_for_one else nxt_tick
            elif sqrt_p != start:
                tick = tick_at_sqrt_ratio(sqrt_p)
        return Swap(out, sqrt_p, tick, crossed)

    def swap_exact_in(self, amount_in: int, zero_for_one: bool) -> int:
        """The amount out of an exact-input swap with no price limit."""
        return self.swap(amount_in, zero_for_one).amount_out if amount_in > 0 else 0

    def amount_out(self, amount_in: int, token_in: str, read_word: Callable[[int], None] | None = None) -> int:
        """The output for ``token_in``, reading any missing bitmap word through ``read_word`` and swapping again."""
        zero_for_one = token_in.lower() == self.token0.lower()
        if not zero_for_one and token_in.lower() != self.token1.lower():
            raise ValueError(f"{token_in} is not in pool {self.address}")
        while True:
            try:
                return self.swap_exact_in(amount_in, zero_for_one)
            except MissingWord as missing:
                if read_word is None:
                    raise
                read_word(missing.word)


POOL_STATE = (
    ("slot0", ("uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool")),
    ("liquidity", ("uint128",)),
    ("fee", ("uint24",)),
    ("tickSpacing", ("int24",)),
    ("token0", ("address",)),
    ("token1", ("address",)),
)


def read_pool(rpc: Rpc, pool: str, block: Block, words_each_side: int = 2) -> Pool:
    """A pool's state at ``block`` with the bitmap words around its tick and every initialized tick in them."""
    state = multicall(rpc, [Call(pool, name, (), out) for name, out in POOL_STATE], block)
    read = [s for s in state if s is not None]
    if len(read) != len(state):
        raise ValueError(f"{pool} is not a V3 pool")
    s0, (liq,), (fee,), (spacing,), (t0,), (t1,) = read
    p = Pool(pool, str(t0), str(t1), int(fee), int(spacing), int(s0[0]), int(s0[1]), int(liq), block)
    centre = (p.tick // p.spacing) >> 8
    read_words(rpc, p, range(centre - words_each_side, centre + words_each_side + 1))
    return p


def read_words(rpc: Rpc, p: Pool, words: range | list[int]) -> None:
    """Read bitmap words, then the ``liquidityNet`` of every tick they mark initialized, in two requests."""
    want = [w for w in words if w not in p.words]
    if not want:
        return
    got = multicall(rpc, [Call(p.address, "tickBitmap", ("int16",), ("uint256",), (w,)) for w in want], p.block)
    ticks: list[int] = []
    for w, r in zip(want, got, strict=True):
        bits = int(r[0]) if r is not None else 0
        p.words[w] = bits
        ticks.extend(((w << 8) + b) * p.spacing for b in range(256) if bits >> b & 1)
    if not ticks:
        return
    info = multicall(rpc, [Call(p.address, "ticks", ("int24",), ("uint128", "int128"), (t,)) for t in ticks], p.block)
    for t, r in zip(ticks, info, strict=True):
        if r is None:
            raise ValueError(f"tick {t} of {p.address} could not be read")
        p.liquidity_net[t] = int(r[1])


def word_reader(rpc: Rpc, p: Pool) -> Callable[[int], None]:
    """What ``Pool.amount_out`` calls for a word it lacks: that word and the next three in the same direction."""

    def read(word: int) -> None:
        read_words(rpc, p, [word - 3, word - 2, word - 1, word, word + 1, word + 2, word + 3])

    return read
