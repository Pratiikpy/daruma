"""E3a: fill markouts at 1, 5, 30 and 300 s and the horizon (PRD T2'), against the vault's own reference."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from daruma_core.analysis.markout import (
    Fill,
    block_at,
    body,
    mark,
    mark_after_the_fact,
    mark_as_due,
    markout_bps,
)
from daruma_core.keeper.duties import Target
from daruma_core.ledger.chain import Ledger, Signer
from daruma_core.ledger.recorder import Recorder, RecordError


def _fill(buy: bool = True, amount_in: int = 1_000_000, amount_out: int = 1_000_000) -> Fill:
    return Fill(
        seq=3, intent_id="0xabc", buy=buy, amount_in=amount_in, amount_out=amount_out, block_hash="0x" + "1" * 64
    )


def test_a_fill_at_the_reference_price_marks_zero_and_a_move_marks_its_size_and_sign() -> None:
    # a buy of the asset (token1) at a price of 1 quote per asset
    assert markout_bps(_fill(), 0, asset_is_token0=False) == 0
    # the reference 100 ticks higher: token1 per token0 rises, so the asset (token1) is worth less in quote
    assert markout_bps(_fill(), 100, asset_is_token0=False).quantize(Decimal("0.01")) == Decimal("-99.50")
    # the same move with the asset as token0 is worth more
    assert markout_bps(_fill(), 100, asset_is_token0=True).quantize(Decimal("0.01")) == Decimal("100.50")
    # a sell gains what a buy loses
    assert markout_bps(_fill(buy=False), 100, asset_is_token0=False).quantize(Decimal("0.01")) == Decimal("100.50")


def test_the_testnet_swap_of_decision_one_marks_near_zero_at_its_own_pool_average() -> None:
    """Decision 1 on testnet, 2026-12-01: 4.667140 USDT for 0.069261 WHSK (WHSK is token1), settled with the
    reference at tick -42102 (BUILD-STATUS 13). Paying the pool's fee and impact, it marks a few bps below zero."""
    f = _fill(amount_in=4667140029253786655, amount_out=69260803645747095)
    bps = markout_bps(f, -42102, asset_is_token0=False)
    assert Decimal(-20) < bps < Decimal(0)


def test_no_reading_no_number() -> None:
    m = mark(_fill(), Target(None, "down", "every venue failed"), 5, "5s", False, 10)
    assert m.bps is None and m.tick is None and m.why == "every venue failed"


class Blocks:
    """Blocks 0..head, two seconds apart from t0, with one block missing a beat (block 7 at +16 s)."""

    def __init__(self, head: int, t0: int = 1_000) -> None:
        self.head = head
        self.times = [t0 + 2 * n + (2 if n >= 7 else 0) for n in range(head + 1)]
        self.calls = 0

    def request(self, method: str, params: list[Any]) -> Any:
        self.calls += 1
        if method == "eth_blockNumber":
            return hex(self.head)
        n = int(params[0], 16) if params[0] != "latest" else self.head
        if n > self.head:
            return None
        return {"number": hex(n), "hash": f"0x{n:064x}", "timestamp": hex(self.times[n])}


def test_block_at_finds_the_first_block_at_or_after_a_moment_and_none_beyond_the_head() -> None:
    rpc: Any = Blocks(40)
    assert block_at(rpc, 1_000, 0)[0] == 0  # type: ignore[index]
    assert block_at(rpc, 1_001, 0)[0] == 1  # type: ignore[index]
    # the missed beat: no block at 1,014 or 1,015, the next is 7 at 1,016
    assert block_at(rpc, 1_015, 3)[0] == 7  # type: ignore[index]
    # a guess too far ahead walks back
    assert block_at(rpc, 1_010, 30)[0] == 5  # type: ignore[index]
    assert block_at(rpc, 9_999, 30) is None


def test_after_the_fact_marks_every_offset_and_the_horizon_on_testnet_and_refuses_mainnet() -> None:
    rpc: Any = Blocks(400)
    seen: list[int] = []

    def tick_at(block_hash: str, ts: int) -> Target:
        seen.append(ts)
        return Target(0, "testnet", "testnet: the pool's own hour average")

    marks = mark_after_the_fact(rpc, 133, _fill(), 10, 1_022, tick_at, False, 900)
    assert [m.label for m in marks] == ["1s", "5s", "30s", "300s", "horizon"]
    assert all(m.bps == "0.00" for m in marks[:4])
    assert seen == [1_024, 1_028, 1_052, 1_322]  # the first block at or after each moment
    assert marks[4].state == "pending" and marks[4].bps is None  # the horizon is past the head
    with pytest.raises(ValueError, match="sampled as it falls due"):
        mark_after_the_fact(rpc, 177, _fill(), 10, 1_022, tick_at, False, 600)


def test_as_due_waits_for_each_offset_never_samples_early_and_keeps_its_lateness() -> None:
    clock = [1_000.0]
    slept: list[float] = []

    def sleep(s: float) -> None:
        slept.append(s)
        clock[0] += s

    rpc: Any = Blocks(10)
    taken: list[int] = []

    def tick_at(block_hash: str, ts: int) -> Target:
        taken.append(ts)
        clock[0] += 7 if ts >= 1_030 else 0  # the 30 s reading itself takes 7 s, so the 300 s one is on time
        return Target(-5, "live", "3 venues fused")

    marks = mark_as_due(rpc, _fill(), 1_000, tick_at, False, clock=lambda: clock[0], sleep=sleep)
    assert taken == [1_001, 1_005, 1_030, 1_300]
    assert all(t >= 1_000 + s for t, s in zip(taken, (1, 5, 30, 300), strict=True))
    assert [m.late_s for m in marks] == [0, 0, 0, 0]
    # a fill marked after its moments passed is recorded late, never back-dated
    clock[0] = 1_100.0
    late = mark_as_due(rpc, _fill(), 1_000, tick_at, False, offsets=(5,), clock=lambda: clock[0], sleep=sleep)
    assert late[0].late_s == 95 and "95 s late" in late[0].why


def test_the_record_takes_a_markout_only_for_the_fill_it_names(tmp_path: Path) -> None:
    ledger = Ledger(tmp_path / "record", Signer(bytes(range(32))))
    ledger.genesis(chain_id=133, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    rec = Recorder(ledger)
    f = rec.fill(intent_id="0xabc", kind="swap", tx_hash="0x" + "4" * 64, block_hash="0x" + "5" * 64,
                 amount_in=1_000_000, amount_out=1_000_000, verdict="CONFIRMED", sources={}, gateway_seq=1)  # fmt: skip
    fill = Fill(f.seq, "0xabc", True, 1_000_000, 1_000_000, "0x" + "5" * 64)
    marks = [mark(fill, Target(0, "testnet", "testnet"), 1, "1s", False, 9)]
    entry = rec.markout(body(fill, marks, False, "testnet: the pool's own hour average"))
    assert entry.kind == "markout" and entry.body["marks"][0]["bps"] == "0.00"
    with pytest.raises(RecordError):
        rec.markout(body(Fill(f.seq, "0xother", True, 1, 1, "0x"), marks, False, "x"))
    with pytest.raises(RecordError):
        rec.markout(body(Fill(0, "0xabc", True, 1, 1, "0x"), marks, False, "x"))
