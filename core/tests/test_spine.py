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


def test_a_refusal_is_committed_with_its_measured_odds_revealed_and_sent_to_settle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Independent audit 2026-12-02: a refused decision raised and nothing reached the book, though PRD V4' and the
    README say refusals are committed and settled; and the odds were a fixed 60%. A refusal now commits the decision not
    to trade (no execution hash), with the odds measured from the pool's history, reveals the same sentence, and goes
    on to settle."""
    from types import SimpleNamespace

    from daruma_core.decision.forecast import odds_of
    from daruma_core.spine import run as spine_run
    from daruma_core.spine.run import NO_TRADE, Spine, State

    sent: list[tuple[str, dict[str, Any]]] = []
    recorded: list[dict[str, Any]] = []
    odds = odds_of({i * 300: 0 for i in range(40)}, horizon_s=3600, step_s=600, distance=30, up=False, span_s=86_400)

    monkeypatch.setattr(spine_run, "read_vault", lambda *a: (None, SimpleNamespace(asset_is_token0=False), None, None))
    monkeypatch.setattr(spine_run, "mean_tick", lambda *a: -42_100)

    def call_view(rpc: Any, to: str, name: str, *rest: Any) -> tuple[Any, ...]:
        return (bytes(32),) if name == "commitmentOf" else (4,)

    monkeypatch.setattr(spine_run, "call_view", call_view)
    real = object.__new__(Spine)
    spine: Any = real
    spine.fresh_reference = lambda: None
    spine.rpc = SimpleNamespace(request=lambda method, params: "0x10")
    spine.vault, spine.book, spine.chain_id = "0xvault", "0xbook", 133
    spine.plan = SimpleNamespace(pool="0x" + "33" * 20, prob_bps=6000, horizon_s=3600, text="Hourly look at WHSK.")
    spine.history = SimpleNamespace(odds=lambda head, **k: odds)
    spine.prob_bps = None
    spine.facts = lambda stage: SimpleNamespace(block_hash="0xhead")
    spine.ruled = lambda f: (SimpleNamespace(approved=False, binding_gate=7, binding_reason="no measured edge",
                                             ruling_id="0xruling"), 12)  # fmt: skip
    spine.ceiling = lambda kind: 1
    spine.signer = lambda: spine_run.Signer(chain_id=133, vault="0x" + "11" * 20, agent="0x" + "22" * 20)
    spine.approval_key = b"\x01" * 32

    def send(a: Any, seq: Any, label: str, s: Any) -> str:
        sent.append((label, a.terms))
        return "0xtx"

    spine.send = send
    spine._committed_id = lambda tx, expected: expected
    book = SimpleNamespace(decision=lambda **k: recorded.append(k))
    monkeypatch.setattr(Spine, "recorder", property(lambda self: book))

    s = State(step="commit")
    real.step_commit(s)
    label, terms = sent[0]
    assert label == "commit" and terms["executionHash"] == NO_TRADE, "no trade is bound to a refusal"
    assert s.note is not None and s.note["trade"] is False and s.note["probBps"] == odds.prob_bps
    assert s.note["above"] is False and s.note["levelTick"] == -42_130, "a buy's claim when the asset is token1"
    assert s.plan_trade is None and s.decision_id == 4
    assert "Refused at gate 7: no measured edge" in (s.text or "") and "times in" in (s.text or "")
    assert recorded[0]["execution_hash"] == NO_TRADE and recorded[0]["text"] == s.text

    real.step_reveal(s)
    assert sent[1][0] == "reveal" and sent[1][1]["text"] == s.text, "the reveal sends exactly the committed sentence"
    assert s.step == "settle", "nothing to swap"
