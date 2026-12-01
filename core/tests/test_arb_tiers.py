"""HSKSwap's other fee tiers for the same two tokens are venues too (AR5): the executor takes any pool the factory
returns for the asset and the quote token, so an arbitrage may buy at one tier and sell at another. Found 2026-12-01:
testnet has no V2 venue, but its WHSK/USDT pools at 0.05% and 0.3% differ in price."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from daruma_core.arbitrage import plan as arb_plan

ASSET = "0x" + "aa" * 20
QUOTE = "0x" + "bb" * 20
LISTED = "0x" + "05" * 20
TIERS = {100: "0x" + "00" * 20, 3000: "0x" + "30" * 20, 10_000: "0x" + "99" * 20}


def test_the_other_tiers_with_liquidity_are_venues_and_the_rest_are_not(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[int] = []

    def call_view(rpc: Any, to: str, name: str, args: Any, out: Any, values: tuple[Any, ...], block: Any) -> Any:
        assert name == "getPool" and values[:2] == (ASSET, QUOTE)
        asked.append(values[2])
        return (TIERS[values[2]],)

    def read_pool(rpc: Any, address: str, block: Any) -> Any:
        # the 1% pool exists but is empty
        return SimpleNamespace(address=address, fee=0, liquidity=0 if address == TIERS[10_000] else 10**21)

    monkeypatch.setattr(arb_plan, "call_view", call_view)
    monkeypatch.setattr(arb_plan, "read_pool", read_pool)
    monkeypatch.setattr(arb_plan, "word_reader", lambda rpc, pool: None)
    monkeypatch.setattr(arb_plan, "pairs_for", lambda *a: [])
    listed: Any = SimpleNamespace(address=LISTED, fee=500, liquidity=10**18)
    vs = arb_plan.venues_for(None, 133, listed, ASSET, QUOTE, "latest")  # type: ignore[arg-type]
    assert asked == [100, 3000, 10_000], "every tier but the listed pool's own"
    assert [(v.name, v.pool, v.kind, v.factory) for v in vs] == [
        ("HSKSwap", LISTED, arb_plan.KIND["v3"], arb_plan.ZERO),
        ("HSKSwap 30 bps", TIERS[3000], arb_plan.KIND["v3"], arb_plan.ZERO),
    ]
