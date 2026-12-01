"""Gas is paid in HSK, so the spine values it at the WHSK pool's price whichever pool trades (found 2026-11-29 while
building X1: it had been valued at the trading pool's price, off by the price of ETH or BTC against HSK)."""

from __future__ import annotations

from typing import Any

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


def test_a_committed_trade_past_its_deadline_goes_to_settlement_not_to_a_swap() -> None:
    """B8 on testnet, 2026-12-01: the reveal landed after the committed trade's deadline, and the vault refused the swap
    (DeadlineInvalid) on every retry. The commitment fixes the deadline, so the swap cannot be repaired; the spine
    records the refusing ruling and goes on to settle the decision at its horizon. A live trade still swaps."""
    from types import SimpleNamespace

    from daruma_core.spine.run import Spine, State

    def run(now: int, approved: int) -> tuple[State, list[str]]:
        calls: list[str] = []
        real = object.__new__(Spine)
        spine: Any = real  # stand-ins replace the chain-facing steps
        spine.fresh_reference = lambda: calls.append("reference")
        # the chain's clock, for the swap's window: already open (the deadline is 1,000, so it opens at 880)
        spine.rpc = SimpleNamespace(request=lambda method, params: {"timestamp": hex(now)})
        spine.facts = lambda stage, trade: SimpleNamespace(now=now)
        spine.ruled = lambda f: (SimpleNamespace(approved_amount_in=approved), 7)

        def send(a: Any, seq: Any, kind: str, s: Any) -> str:
            calls.append(kind)
            return "0xswap"

        spine.send = send
        spine.approval_key = b"k" * 32
        trade = {"pool": "0x" + "1" * 40, "buy": True, "amountIn": 10, "minOut": 1, "deadline": 1_000,
                 "executionHash": "0x" + "2" * 64}  # fmt: skip
        state = State(step="swap", decision_id=0, plan_trade=trade, ruling_id="r")
        try:
            real.step_swap(state)
        except Exception as e:  # the live path reaches the real approval, which these stand-ins cannot satisfy
            calls.append(type(e).__name__)
        return state, calls

    # before the vault's window opens (deadline 1,000 less 120 s) the swap waits for it, reading nothing else
    early, calls = run(now=870, approved=0)
    assert early.step == "swap" and calls == ["Waiting"]
    lapsed, calls = run(now=1_001, approved=0)
    assert lapsed.step == "settle" and lapsed.swap_tx is None
    assert calls == ["reference"]
    # refused while the deadline still stands: not closed, the approval path is taken (and refuses)
    live, calls = run(now=999, approved=0)
    assert live.step == "swap" and "swap" not in calls and len(calls) == 2


def test_the_safety_verdict_is_had_before_the_block_is_pinned_and_before_the_reference(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """B8 on testnet, 2026-12-01: the facts pinned a block, then asked for the safety verdict; the first check forked
    the chain two minutes later, so its verdict was newer than the pinned block and was refused, and the reference
    written before it had aged past the kernel's 30 s. The verdict now comes first in both places."""
    from types import SimpleNamespace

    from daruma_core.kernel.types import SimulationStage
    from daruma_core.spine import run as spine_run
    from daruma_core.spine.run import Spine

    order: list[str] = []

    class Cut(Exception):
        pass

    def head(method: str, params: list[Any]) -> Any:
        order.append(method)
        raise Cut

    def verdict(*args: Any) -> dict[str, Any]:
        order.append("verdict")
        return {}

    monkeypatch.setattr(spine_run, "fetch_safety", verdict)
    real = object.__new__(Spine)
    spine: Any = real
    spine.agent_gateway = SimpleNamespace(url="http://127.0.0.1:1", token="t")
    spine.plan = SimpleNamespace(pool="0x" + "1" * 40)
    spine.rpc = SimpleNamespace(request=head)
    with pytest.raises(Cut):
        real.facts(SimulationStage.QUOTE)
    assert order == ["verdict", "eth_getBlockByNumber"]

    order.clear()
    spine.keeper = SimpleNamespace(pass_once=lambda **k: order.append("reference"), in_flight={})
    real.fresh_reference()
    assert order == ["verdict", "reference"]
