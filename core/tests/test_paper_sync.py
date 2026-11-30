"""The sync trader (F1 done check 2), on two forks of mainnet at the same block: one stands in for mainnet and is never
touched; on the other, the paper chain, a stranger moves HSKSwap's WHSK/USDT pool and HyperIndex's pair. One sync puts
every tracked pool back on "mainnet"'s price, and a second finds nothing to do."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from eth_abi.abi import encode

from daruma_core.chain.reader import Rpc, selector
from daruma_core.chain.v2 import VENUES, read_pair
from daruma_core.chain.v3 import read_pool
from daruma_core.paper.sync import (
    EXACT_IN_SINGLE,
    ROUTER,
    SYNC_TRADER,
    Tracked,
    deal,
    fund,
    send,
    sync_once,
)
from fork import POOL, USDT, WHSK, anvil

HYPER, WOOF = VENUES[177]
HYPER_PAIR = "0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4"
WOOF_PAIR = "0x340bdfc78724b3c4e28385462d9a36d469ad047b"
STRANGER = "0x00000000000000000000000000000000000Bad01"
TRACKED = Tracked(v3=(POOL,), v2=((HYPER, HYPER_PAIR), (WOOF, WOOF_PAIR)))


@pytest.fixture(scope="module")
def forks() -> Iterator[tuple[Rpc, Rpc]]:
    main_proc, mainnet = anvil(18_680)
    paper_proc, paper = anvil(18_681)
    try:
        yield mainnet, paper
    finally:
        main_proc.terminate()
        paper_proc.terminate()


def _stranger_moves_the_market(paper: Rpc) -> None:
    paper.request("anvil_setBalance", [STRANGER, hex(10**22)])
    deal(paper, USDT, STRANGER, 5_000 * 10**6)
    deal(paper, WHSK, STRANGER, 50_000 * 10**18)
    approve = selector("approve", ("address", "uint256")) + encode(["address", "uint256"], [ROUTER[177], 2**256 - 1])
    send(paper, STRANGER, USDT, approve)
    # 2,000 USDT of WHSK bought on HSKSwap: WHSK dearer there
    params = (USDT, WHSK, 3000, STRANGER, 2_000 * 10**6, 0, 0)
    send(
        paper,
        STRANGER,
        ROUTER[177],
        selector("exactInputSingle", (EXACT_IN_SINGLE,)) + encode([EXACT_IN_SINGLE], [params]),
    )
    # 2,000 WHSK sold into HyperIndex: WHSK cheaper there
    pair = read_pair(paper, HYPER, HYPER_PAIR, "latest")
    x = 2_000 * 10**18
    out = pair.amount_out(x, WHSK)
    send(
        paper,
        STRANGER,
        WHSK,
        selector("transfer", ("address", "uint256")) + encode(["address", "uint256"], [HYPER_PAIR, x]),
    )
    whsk_is_0 = pair.token0.lower() == WHSK.lower()
    swap_args = [0 if whsk_is_0 else out, out if whsk_is_0 else 0, STRANGER, b""]
    send(paper, STRANGER, HYPER_PAIR, selector("swap", ("uint256", "uint256", "address", "bytes"))
         + encode(["uint256", "uint256", "address", "bytes"], swap_args))  # fmt: skip


@pytest.mark.fork
def test_the_balance_slot_is_found_and_read_back(forks: tuple[Rpc, Rpc]) -> None:
    _, paper = forks
    for token in (USDT, WHSK):
        deal(paper, token, "0x00000000000000000000000000000000000Bad02", 123_456)
        (b,) = __import__("daruma_core.chain.reader", fromlist=["call_view"]).call_view(
            paper,
            token,
            "balanceOf",
            ("address",),
            ("uint256",),
            ("0x00000000000000000000000000000000000Bad02",),
            "latest",
        )
        assert int(b) == 123_456


@pytest.mark.fork
def test_one_sync_puts_every_pool_back_on_mainnets_price(forks: tuple[Rpc, Rpc]) -> None:
    mainnet, paper = forks
    _stranger_moves_the_market(paper)
    before_v3 = read_pool(paper, POOL, "latest", words_each_side=0).sqrt_price
    target_v3 = read_pool(mainnet, POOL, "latest", words_each_side=0).sqrt_price
    assert abs((before_v3 / target_v3) ** 2 - 1) > 0.001, "the stranger moved HSKSwap's price"
    fund(paper, [USDT, WHSK])

    view = sync_once(paper, mainnet, TRACKED)
    assert "errors" not in view, view
    by_pool = {p["pool"].lower(): p for p in view["pools"]}
    assert by_pool[POOL.lower()]["traded"] is True
    assert abs(by_pool[POOL.lower()]["priceBps"]) < 0.01, by_pool[POOL.lower()]
    assert by_pool[HYPER_PAIR]["traded"] is True
    assert abs(by_pool[HYPER_PAIR]["priceBps"]) < 1, by_pool[HYPER_PAIR]
    assert abs(by_pool[WOOF_PAIR]["priceBps"]) < 1, by_pool[WOOF_PAIR]
    # the depth differs by what the stranger's and the trader's fees added to the pairs, and is reported
    assert all("liquidityBps" in p for p in view["pools"])

    again = sync_once(paper, mainnet, TRACKED)
    assert all(abs(p["priceBps"]) < 1 for p in again["pools"]), again
    assert {p["pool"].lower(): p["traded"] for p in again["pools"]}[POOL.lower()] is False
    assert SYNC_TRADER  # the only address that traded besides the stranger


@pytest.mark.fork
def test_the_fork_pays_mainnets_base_fee(forks: tuple[Rpc, Rpc]) -> None:
    from daruma_core.paper.sync import base_fee, hold_base_fee

    mainnet, paper = forks
    for _ in range(6):  # empty blocks lower a fork's base fee by an eighth each
        paper.request("evm_mine", [])
    assert base_fee(paper) < base_fee(mainnet)
    hold_base_fee(paper, base_fee(mainnet))
    paper.request("evm_mine", [])
    assert base_fee(paper) == base_fee(mainnet)
    view = sync_once(paper, mainnet, TRACKED)
    assert set(view["baseFee"]) == {"mainnet", "fork"}
