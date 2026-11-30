"""AR1 (PRD W4): the other DEXs on HSK Chain read exactly. The math to the wei; on mainnet, the reserves are the pair's
own ``getReserves`` and WoofSwap's output is its own ``getAmountOut`` at the same block; on a mainnet fork, a real swap
on each venue pays exactly the computed amount, and on HyperIndex one wei more is refused by the pair's K check."""

from __future__ import annotations

import time
from fractions import Fraction

import pytest

from daruma_core.chain.reader import Reverted, Rpc, call_view
from daruma_core.chain.v2 import VENUES, Pair, Venue, amount_out, pairs_for, read_pair
from fork import ACCOUNTS, USDT, WHSK, anvil, calldata

MAINNET = "https://mainnet.hsk.xyz"
HYPER, WOOF = VENUES[177]


# ------------------------------------------------------------------------------------------------ the math


def test_uniswap_v2_output_is_the_library_formula_floored() -> None:
    # an independent computation with exact fractions, then floored as Solidity does
    for amount, r_in, r_out in [
        (10**18, 454 * 10**18, 36 * 10**6),
        (1, 10**6, 10**6),
        (5 * 10**6, 36 * 10**6, 454 * 10**18),
    ]:
        exact = Fraction(amount * 997 * r_out, r_in * 1000 + amount * 997)
        assert amount_out("univ2", amount, r_in, r_out, 30) == int(exact)


def test_solidly_volatile_output_takes_the_fee_from_the_input_first() -> None:
    amount, r_in, r_out, fee = 10**18, 519_473_535_334_404_662_549, 41_813_402, 20
    a = amount - amount * fee // 10_000
    assert amount_out("solidly", amount, r_in, r_out, fee) == a * r_out // (r_in + a)
    # the fee is a setting: a higher one pays less
    assert amount_out("solidly", amount, r_in, r_out, 50) < amount_out("solidly", amount, r_in, r_out, 20)


def test_nothing_in_or_an_empty_side_pays_nothing_and_a_paused_venue_pays_nothing() -> None:
    assert amount_out("univ2", 0, 10, 10, 30) == 0
    assert amount_out("solidly", 10, 0, 10, 20) == 0
    pair = Pair(WOOF, "0xpair", WHSK, USDT, 10**21, 10**8, 20, True, 1)
    assert pair.amount_out(10**18, WHSK) == 0
    with pytest.raises(ValueError, match="not in pair"):
        pair.reserves_for("0x0000000000000000000000000000000000000001")


# ------------------------------------------------------------------------------------------------ on mainnet


@pytest.fixture(scope="module")
def mainnet() -> tuple[Rpc, int]:
    rpc = Rpc(MAINNET, timeout_s=30)
    return rpc, int(rpc.request("eth_blockNumber", []), 16) - 2


@pytest.mark.live
def test_each_venues_whsk_usdt_pair_is_found_and_its_reserves_are_its_own(mainnet: tuple[Rpc, int]) -> None:
    rpc, block = mainnet
    found = pairs_for(rpc, 177, WHSK, USDT, block)
    pairs = [p for p in found if isinstance(p, Pair)]
    assert [p.venue.name for p in pairs] == ["HyperIndex", "WoofSwap"], found
    for p in pairs:
        raw = call_view(rpc, p.pair, "getReserves", (), ("uint256", "uint256", "uint256"), (), block)
        assert (p.reserve0, p.reserve1) == (raw[0], raw[1])
        assert {p.token0.lower(), p.token1.lower()} == {WHSK.lower(), USDT.lower()}
    assert pairs[0].fee_bps == 30
    assert 0 < pairs[1].fee_bps <= 50


@pytest.mark.live
def test_woofswaps_output_is_its_own_get_amount_out_at_the_same_block(mainnet: tuple[Rpc, int]) -> None:
    rpc, block = mainnet
    woof = next(p for p in pairs_for(rpc, 177, WHSK, USDT, block) if isinstance(p, Pair) and p.venue is WOOF)
    for token_in, amounts in [(WHSK, [1, 10**15, 10**18, 25 * 10**18]), (USDT, [1, 10**4, 10**6, 5 * 10**6])]:
        for amount in amounts:
            (own,) = call_view(rpc, woof.pair, "getAmountOut", ("uint256", "address"), ("uint256",),
                               (amount, token_in), block)  # fmt: skip
            assert woof.amount_out(amount, token_in) == own, (token_in, amount)


@pytest.mark.live
def test_a_chain_without_these_venues_has_none() -> None:
    assert VENUES[133] == ()
    rpc = Rpc("https://testnet.hsk.xyz", timeout_s=30)
    assert rpc.request("eth_getCode", [HYPER.factory, "latest"]) in ("0x", "0x0")


# ------------------------------------------------------------------------------------------------ real swaps on a fork


def _balance(rpc: Rpc, token: str, who: str) -> int:
    (b,) = call_view(rpc, token, "balanceOf", ("address",), ("uint256",), (who,), "latest")
    return int(b)


def _send(rpc: Rpc, frm: str, to: str, data: str, value: int = 0) -> dict[str, object]:
    tx = rpc.request("eth_sendTransaction", [{"from": frm, "to": to, "data": data, "value": hex(value),
                                              "gas": hex(500_000)}])  # fmt: skip
    for _ in range(100):
        receipt = rpc.request("eth_getTransactionReceipt", [tx])
        if receipt is not None:
            return dict(receipt)
        time.sleep(0.1)
    raise AssertionError(f"no receipt for {tx}")


@pytest.mark.fork
@pytest.mark.parametrize("venue", [HYPER, WOOF], ids=lambda v: v.name)
def test_a_real_swap_on_a_mainnet_fork_pays_exactly_the_computed_amount(venue: Venue) -> None:
    proc, rpc = anvil(18_640 + (0 if venue is HYPER else 1))
    try:
        me = ACCOUNTS["stranger"]
        _send(rpc, me, WHSK, calldata("deposit", (), ()), 5 * 10**18)
        found = [p for p in pairs_for(rpc, 177, WHSK, USDT, "latest") if isinstance(p, Pair) and p.venue is venue]
        assert found, f"{venue.name} has no WHSK/USDT pair at the fork block"
        pair = read_pair(rpc, venue, found[0].pair, "latest")
        amount = 10**18
        want = pair.amount_out(amount, WHSK)
        assert want > 0
        whsk_is_0 = pair.token0.lower() == WHSK.lower()
        before = _balance(rpc, USDT, me)
        _send(rpc, me, WHSK, calldata("transfer", ("address", "uint256"), (pair.pair, amount)))
        outs = (0, want) if whsk_is_0 else (want, 0)
        if venue is HYPER:
            # one wei more than computed is refused by the pair's own K check: the formula is the exact maximum
            over = (0, want + 1) if whsk_is_0 else (want + 1, 0)
            with pytest.raises(Reverted):
                rpc.request("eth_call", [{"from": me, "to": pair.pair, "data": calldata(
                    "swap", ("uint256", "uint256", "address", "bytes"), (*over, me, b""))}, "latest"])  # fmt: skip
        receipt = _send(rpc, me, pair.pair,
                        calldata("swap", ("uint256", "uint256", "address", "bytes"), (*outs, me, b"")))  # fmt: skip
        assert receipt["status"] == "0x1"
        assert _balance(rpc, USDT, me) - before == want
    finally:
        proc.terminate()
        proc.wait(timeout=30)


@pytest.mark.live
def test_a_recorded_frame_carries_the_venues_and_their_outputs_recompute(mainnet: tuple[Rpc, int]) -> None:
    from daruma_core.evidence import frames

    rpc, _ = mainnet
    f = frames.build(rpc, 177)
    whsk = [v for v in f["venues"] if v["asset"].lower() == WHSK.lower() and "missing" not in v]
    assert [v["venue"] for v in whsk] == ["HyperIndex", "WoofSwap"]
    for v in whsk:
        kind, fee = v["kind"], v["feeBps"]
        r_whsk, r_usdt = (
            (v["reserve0"], v["reserve1"]) if v["token0"].lower() == WHSK.lower() else (v["reserve1"], v["reserve0"])
        )
        assert v["buy"]["out"] == amount_out(kind, v["buy"]["in"], r_usdt, r_whsk, fee)
        assert v["sell"]["out"] == amount_out(kind, v["sell"]["in"], r_whsk, r_usdt, fee)
    # every other asset's venues are either read or say why not: never silently absent
    assert all("missing" in v or "reserve0" in v for v in f["venues"])
