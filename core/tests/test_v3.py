"""AR2 (PRD T10): Uniswap V3 swap math, exact. The tick math against its known values; on mainnet, the output of a swap
of any size equals HSKSwap's own QuoterV2 at the same block, on all three pools, both ways, from one unit to sizes that
cross many initialized ticks and bitmap words."""

from __future__ import annotations

import pytest
from eth_abi.abi import decode, encode

from daruma_core.chain.quote import QUOTER_V2, quote_exact_input
from daruma_core.chain.reader import Rpc, block_param, selector
from daruma_core.chain.v3 import (
    MAX_SQRT_RATIO,
    MAX_TICK,
    MIN_SQRT_RATIO,
    MIN_TICK,
    MissingWord,
    Pool,
    read_pool,
    sqrt_ratio_at_tick,
    tick_at_sqrt_ratio,
    word_reader,
)

MAINNET = "https://mainnet.hsk.xyz"
POOLS = {
    "WHSK/USDT": "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC",
    "WETH/USDT": "0xb92b79ed6b370D5cFee2E14B1D0983C258304C16",
    "WBTC/USDT": "0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A",
}


def test_tick_math_meets_its_known_values() -> None:
    assert sqrt_ratio_at_tick(MIN_TICK) == MIN_SQRT_RATIO
    assert sqrt_ratio_at_tick(MAX_TICK) == MAX_SQRT_RATIO
    assert sqrt_ratio_at_tick(0) == 1 << 96
    for t in (-887_271, -50_000, -1, 1, 69_314, 887_271):
        r = sqrt_ratio_at_tick(t)
        assert tick_at_sqrt_ratio(r) == t
        assert tick_at_sqrt_ratio(r - 1) == t - 1
    with pytest.raises(ValueError):
        sqrt_ratio_at_tick(MAX_TICK + 1)


@pytest.fixture(scope="module")
def mainnet() -> tuple[Rpc, int]:
    rpc = Rpc(MAINNET, timeout_s=30)
    return rpc, int(rpc.request("eth_blockNumber", []), 16) - 2


@pytest.mark.live
@pytest.mark.parametrize("name", list(POOLS))
def test_every_size_both_ways_equals_the_quoter_at_the_same_block(mainnet: tuple[Rpc, int], name: str) -> None:
    rpc, block = mainnet
    pool = read_pool(rpc, POOLS[name], block)
    more = word_reader(rpc, pool)
    checked = crossings = 0
    for token_in, token_out, scale in [(pool.token0, pool.token1, 0), (pool.token1, pool.token0, 1)]:
        # from one unit to sizes far past the pool's depth, so the walk crosses ticks and reads further words
        unit = 10 ** (18 if token_in.lower() != "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029" else 6)
        sizes = [1, unit // 1000, unit, 7 * unit, 50 * unit, 400 * unit, 5_000 * unit]
        if name != "WHSK/USDT" and token_in.lower() != "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029":
            sizes = [1, unit // 10**6, unit // 1000, unit // 50, unit // 4, 2 * unit]  # WETH and WBTC are worth more
        for amount in sizes:
            q = quote_exact_input(rpc, 177, token_in, token_out, pool.fee, amount, pool.sqrt_price, block)
            ours = pool.amount_out(amount, token_in, more)
            if not q.ok:
                # the quoter reverts when the pool cannot fill the size: ours must not invent an output then either
                assert ours == 0 or q.revert, (name, token_in, amount)
                continue
            assert ours == q.amount_out, (name, scale, amount, ours, q.amount_out)
            # and the quoter's two other answers: where the price ends, and how many initialized ticks it crossed
            sqrt_after, crossed = _quoter_state(rpc, token_in, token_out, pool.fee, amount, block)
            s = pool.swap(amount, token_in.lower() == pool.token0.lower())
            assert (s.sqrt_price_after, s.ticks_crossed) == (sqrt_after, crossed), (name, amount)
            crossings += crossed
            checked += 1
    assert checked >= 8
    if name == "WHSK/USDT":
        # this pool has an initialized tick within a few hundred ticks of its price: the large buys cross it
        assert crossings > 0


def _quoter_state(rpc: Rpc, token_in: str, token_out: str, fee: int, amount: int, block: int) -> tuple[int, int]:
    args = ("(address,address,uint256,uint24,uint160)",)
    data = selector("quoteExactInputSingle", args) + encode(list(args), [(token_in, token_out, amount, fee, 0)])
    raw = rpc.request("eth_call", [{"to": QUOTER_V2[177], "data": "0x" + data.hex()}, block_param(block)])
    _, after, crossed, _ = decode(["uint256", "uint160", "uint32", "uint256"], bytes.fromhex(str(raw)[2:]))
    return int(after), int(crossed)


def test_a_swap_that_reaches_an_unread_word_asks_for_it_and_never_guesses() -> None:
    # one bitmap word read, empty: a large enough swap walks off its edge and must stop there
    pool = Pool("0xpool", "0xa", "0xb", 3000, 60, 1 << 96, 0, 10**18, 1, words={0: 0})
    with pytest.raises(MissingWord) as caught:
        pool.amount_out(10**30, "0xb")
    assert caught.value.word == 1
    asked: list[int] = []

    def read(word: int) -> None:
        asked.append(word)
        for w in range(word - 3, word + 4):
            pool.words.setdefault(w, 0)

    assert pool.amount_out(10**30, "0xb", read) > 0
    assert asked[0] == 1
