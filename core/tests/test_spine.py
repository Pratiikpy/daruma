"""Gas is paid in HSK, so the spine values it at the WHSK pool's price whichever pool trades (found 2026-11-29 while
building X1: it had been valued at the trading pool's price, off by the price of ETH or BTC against HSK)."""

from __future__ import annotations

import pytest

from daruma_core.spine.facts import WHSK, hsk_pool

WETH_POOL = "0x00000000000000000000000000000000000000e7"
WHSK_POOL = "0x4ff515761864e7838b0adb8b5b2b8b7a068905dc"
WETH = "0x0000000000000000000000000000000000000e70"
ZERO = "0x" + "00" * 20


def test_a_whsk_pool_values_its_own_gas() -> None:
    assert hsk_pool(WHSK_POOL, WHSK[177].upper().replace("0X", "0x"), 177, lambda _a: ZERO) == WHSK_POOL


def test_another_pool_values_gas_at_the_listed_whsk_pool() -> None:
    asked: list[str] = []

    def pool_of(asset: str) -> str:
        asked.append(asset)
        return WHSK_POOL

    assert hsk_pool(WETH_POOL, WETH, 177, pool_of) == WHSK_POOL
    assert asked == [WHSK[177]]


def test_no_listed_whsk_pool_refuses_rather_than_guess() -> None:
    with pytest.raises(ValueError, match="lists no WHSK pool"):
        hsk_pool(WETH_POOL, WETH, 177, lambda _a: ZERO)
    with pytest.raises(ValueError, match="no wrapped HSK known for chain 1"):
        hsk_pool(WETH_POOL, WETH, 1, lambda _a: WHSK_POOL)


def test_the_addresses_are_the_gateway_table() -> None:
    from pathlib import Path

    table = (Path(__file__).resolve().parents[2] / "gateway" / "src" / "config" / "networks.ts").read_text().lower()
    for address in WHSK.values():
        assert address in table
