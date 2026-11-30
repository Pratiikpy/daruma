"""AR2 (PRD T10): an arbitrage is sized exactly, matching independent solvers to rounding.

Two independent solvers: an exhaustive scan of every integer size, and the textbook closed-form optimum for two
constant-product pools (``x* = (sqrt(ga·gb·Ra_in·Ra_out·Rb_in·Rb_out) - Ra_in·Rb_in) / (ga·(Rb_in + gb·Ra_out))``). On
mainnet, the plan across HSKSwap's V3 pool and the V2 venues at one block is checked against a dense grid of exact
evaluations, and each leg against the venue's own answer."""

from __future__ import annotations

import math
from fractions import Fraction

import pytest

from daruma_core.chain.reader import Rpc
from daruma_core.chain.v2 import Pair, amount_out, pairs_for
from daruma_core.chain.v3 import read_pool, word_reader
from daruma_core.execution.arb import Out, best, peak, profit, size

USDT = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"
WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"
POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"


def v2(r_in: int, r_out: int, fee: int = 30) -> Out:
    return lambda x: amount_out("univ2", x, r_in, r_out, fee)


def _legs(p: Pair) -> tuple[Out, Out]:
    """A V2 pair's two legs: USDT in for the asset, the asset in for USDT."""
    return (lambda x: p.amount_out(x, USDT), lambda y: p.amount_out(y, WHSK))


def test_the_size_is_every_integers_best_on_an_exhaustive_scan() -> None:
    # venue A sells the asset cheap (1 USDT buys 12.5), venue B buys it dear (12 asset fetch 1.0 USDT)
    buy, sell = v2(4_000_000, 50_000_000), v2(48_000_000, 4_000_000)
    cap = 60_000
    _x, gain = peak(buy, sell, cap)
    scan = max(range(cap + 1), key=lambda i: (profit(buy, sell, i), -i))
    assert profit(buy, sell, scan) == gain
    assert gain > 0


def test_the_size_matches_the_closed_form_optimum_of_two_constant_product_pools() -> None:
    ra_in, ra_out = 36_076_520, 454_267_543_237_946_256_137  # HyperIndex-like: USDT in, WHSK out
    rb_in, rb_out = 400_000 * 10**18, 34_000_000_000  # a deeper pool at a higher WHSK price
    ga = gb = Fraction(997, 1000)
    root = math.isqrt(int(ga * gb * ra_in * ra_out * rb_in * rb_out * 10**12)) / 10**6
    x_star = (root - ra_in * rb_in) / float(ga * (rb_in + gb * ra_out))
    x, gain = peak(v2(ra_in, ra_out), v2(rb_in, rb_out), 10**9)
    buy, sell = v2(ra_in, ra_out), v2(rb_in, rb_out)
    # to rounding: the profit is the continuous maximum's to within one unit (the top is flat, so the size may differ
    # by a fraction of a percent), and no worse than the exact profit at the continuous optimum's neighbours
    g = Fraction(997, 1000)

    def smooth(v: Fraction) -> Fraction:
        y = g * v * ra_out / (ra_in + g * v)
        return g * y * rb_out / (rb_in + g * y) - v

    assert smooth(Fraction(x_star)) - gain < 1
    assert abs(x - x_star) / x_star < 0.005
    for near in (math.floor(x_star), math.ceil(x_star)):
        assert gain >= profit(buy, sell, near)


def test_no_gap_no_plan_and_gas_is_paid_before_calling_it_profit() -> None:
    same = v2(10**9, 10**9)
    assert size("a", same, "b", same, gas_quote=0, max_in=10**8) is None
    buy, sell = v2(4_000_000, 50_000_000), v2(48_000_000, 4_000_000)
    _, gain = peak(buy, sell, 10**8)
    assert size("a", buy, "b", sell, gas_quote=gain, max_in=10**8) is None
    plan = size("a", buy, "b", sell, gas_quote=gain - 1, max_in=10**8)
    assert plan is not None and plan.net == 1


def test_a_cap_below_the_peak_sets_the_size_and_says_so() -> None:
    buy, sell = v2(4_000_000, 50_000_000), v2(48_000_000, 4_000_000)
    plan = size("a", buy, "b", sell, gas_quote=0, max_in=5_000)
    # the peak lies far beyond 5,000: the cap set the size, and within it the size is every integer's best
    assert plan is not None and plan.capped and plan.amount_in <= 5_000
    assert plan.gross == max(profit(buy, sell, i) for i in range(5_001))
    free = size("a", buy, "b", sell, gas_quote=0, max_in=10**8)
    assert free is not None and not free.capped


def test_best_takes_the_more_profitable_direction() -> None:
    cheap, dear = (
        (v2(4_000_000, 50_000_000), v2(50_000_000, 4_000_000)),
        (v2(4_000_000, 48_000_000), v2(48_000_000, 4_000_000)),
    )
    plan = best({"cheap": cheap, "dear": dear}, gas_quote=0, max_in=10**8)
    assert plan is not None and (plan.buy_venue, plan.sell_venue) == ("cheap", "dear")


@pytest.mark.live
def test_on_mainnet_the_plan_beats_a_dense_grid_and_each_leg_is_the_venues_own() -> None:
    rpc = Rpc("https://mainnet.hsk.xyz", timeout_s=30)
    block = int(rpc.request("eth_blockNumber", []), 16) - 2
    pool = read_pool(rpc, POOL, block)
    more = word_reader(rpc, pool)
    venues: dict[str, tuple[Out, Out]] = {
        "HSKSwap": (lambda x: pool.amount_out(x, USDT, more), lambda y: pool.amount_out(y, WHSK, more))
    }
    for p in pairs_for(rpc, 177, WHSK, USDT, block):
        if isinstance(p, Pair):
            venues[p.venue.name] = _legs(p)
    cap = 200 * 10**6
    for a, (buy, _) in venues.items():
        for b, (_, sell) in venues.items():
            if a == b:
                continue
            x, gain = peak(buy, sell, cap)
            grid = [cap * k // 2_000 for k in range(2_001)]
            assert gain >= max(profit(buy, sell, g) for g in grid), (a, b)
            if x:
                # the legs are what the venues would pay
                assert buy(x) > 0 and sell(buy(x)) - x == gain
    # the answer on this block, either way: a plan that clears 0.05 USDT of gas, or none
    plan = best(venues, gas_quote=50_000, max_in=cap)
    assert plan is None or plan.net > 0
