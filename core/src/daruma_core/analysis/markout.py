"""Fill markouts (PRD T2', second sentence; E3a): every fill marked against the reference at 1, 5, 30 and 300 seconds
after it and at its decision's settlement horizon.

A markout says what the fill was worth a moment later, in basis points of what it cost: positive when the reference
then valued what was received above what was given. It is measured against the same reference the vault is guarded
by (``keeper.runner.WorldTargets``): on mainnet the venues fused, each reading recorded as a ``reference`` entry; on
testnet the pool's own hour average, which is no world price and is labelled so on every markout.

Testnet's reference is the pool's own history, so it can be read at any past block and a fill is marked after the
fact. Mainnet's world price comes from live order books, which keep no history: there the offsets are sampled as they
fall due, and one sampled late says by how much; one that could not be had says why. Nothing is ever filled in from
another source.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal, localcontext
from typing import Any

from daruma_core.chain.reader import Rpc
from daruma_core.keeper.duties import Target
from daruma_core.reference.testnet import TESTNET_CHAIN_ID

OFFSETS_S = (1, 5, 30, 300)
"""The seconds after a fill it is marked at (PRD T2'); the settlement horizon is marked as well."""
BLOCK_TIME_S = 2
"""HSK Chain's block time (research/hsk/HSK_FACTS.md): the first guess of a block by time, then walked to it."""
LATE_TOLERANCE_S = 2
"""On mainnet, a sample taken more than this late is still recorded, with its lateness; it is never back-dated."""

TickAt = Callable[[str, int], Target]
"""The reference's tick at (block hash, unix seconds): ``WorldTargets.tick_for`` bound to one pool and record."""


@dataclass(frozen=True)
class Fill:
    """One fill as the record holds it, in the token's own units."""

    seq: int
    intent_id: str
    buy: bool
    amount_in: int
    amount_out: int
    block_hash: str


@dataclass(frozen=True)
class Mark:
    after_s: int
    label: str
    """"1s", "5s", "30s", "300s" or "horizon"."""
    tick: int | None
    bps: str | None
    """The markout in basis points, to two decimals, or None when no reference could be had."""
    state: str
    why: str
    block: int | None
    late_s: int


def quote_per_asset(tick: int, asset_is_token0: bool) -> Decimal:
    """The pool's price at ``tick`` as quote-token units per asset-token unit (raw, before decimals)."""
    with localcontext() as ctx:
        ctx.prec = 50
        p = Decimal("1.0001") ** tick  # token1 per token0
        return p if asset_is_token0 else 1 / p


def markout_bps(fill: Fill, tick: int, asset_is_token0: bool) -> Decimal:
    """What ``fill`` was worth at the reference ``tick``, in basis points of what it gave. A buy gave quote and
    received the asset; a sell gave the asset and received quote."""
    with localcontext() as ctx:
        ctx.prec = 50
        q = quote_per_asset(tick, asset_is_token0)
        if fill.buy:
            got, gave = Decimal(fill.amount_out) * q, Decimal(fill.amount_in)
        else:
            got, gave = Decimal(fill.amount_out), Decimal(fill.amount_in) * q
        return ((got / gave) - 1) * 10_000


def block_at(rpc: Rpc, at: int, near: int) -> tuple[int, str, int] | None:
    """The first block whose timestamp is at or after ``at`` (unix seconds), found from ``near`` (a block number):
    (number, hash, timestamp), or None when the chain has not reached ``at`` yet."""

    def read(n: int) -> dict[str, Any] | None:
        b = rpc.request("eth_getBlockByNumber", [hex(n), False])
        return b if isinstance(b, dict) else None

    head = int(str(rpc.request("eth_blockNumber", [])), 16)
    start = read(min(near, head))
    if start is None:
        return None
    n = min(head, int(start["number"], 16) + max(0, (at - int(start["timestamp"], 16)) // BLOCK_TIME_S))
    b = read(n)
    while b is not None and int(b["timestamp"], 16) < at:
        if n >= head:
            return None
        n += 1
        b = read(n)
    while b is not None and n > 0:
        before = read(n - 1)
        if before is None or int(before["timestamp"], 16) < at:
            break
        n, b = n - 1, before
    if b is None:
        return None
    return n, str(b["hash"]), int(b["timestamp"], 16)


def mark(fill: Fill, target: Target, after_s: int, label: str, asset_is_token0: bool, block: int | None,
         late_s: int = 0) -> Mark:  # fmt: skip
    """One mark from one reading: no reading, no number."""
    if target.tick is None:
        return Mark(after_s, label, None, None, target.state, target.why, block, late_s)
    bps = markout_bps(fill, target.tick, asset_is_token0).quantize(Decimal("0.01"))
    return Mark(after_s, label, target.tick, str(bps), target.state, target.why, block, late_s)


def mark_after_the_fact(rpc: Rpc, chain_id: int, fill: Fill, fill_block: int, fill_time: int, tick_at: TickAt,
                        asset_is_token0: bool, horizon_s: int | None) -> list[Mark]:  # fmt: skip
    """Testnet: each offset read at the first block at or after it, from the pool's own history."""
    if chain_id != TESTNET_CHAIN_ID:
        raise ValueError("only testnet's reference can be read at a past block; mainnet's is sampled as it falls due")
    offsets = [(s, f"{s}s") for s in OFFSETS_S] + ([(horizon_s, "horizon")] if horizon_s else [])
    marks: list[Mark] = []
    for after_s, label in offsets:
        found = block_at(rpc, fill_time + after_s, fill_block + after_s // BLOCK_TIME_S)
        if found is None:
            marks.append(Mark(after_s, label, None, None, "pending", "the chain has not reached it yet", None, 0))
            continue
        number, block_hash, ts = found
        marks.append(mark(fill, tick_at(block_hash, ts), after_s, label, asset_is_token0, number))
    return marks


def mark_as_due(rpc: Rpc, fill: Fill, fill_time: int, tick_at: TickAt, asset_is_token0: bool,
                offsets: tuple[int, ...] = OFFSETS_S, clock: Callable[[], float] = time.time,
                sleep: Callable[[float], None] = time.sleep) -> list[Mark]:  # fmt: skip
    """Mainnet: each offset sampled live when it falls due, at the head of that moment. A sample can only be late,
    never early, and its lateness is kept."""
    marks: list[Mark] = []
    for after_s in offsets:
        due = fill_time + after_s
        wait = due - clock()
        if wait > 0:
            sleep(wait)
        head = rpc.request("eth_getBlockByNumber", ["latest", False])
        now = int(clock())
        late = max(0, now - due)
        m = mark(fill, tick_at(str(head["hash"]), now), after_s, f"{after_s}s", asset_is_token0,
                 int(head["number"], 16), late)  # fmt: skip
        if late > LATE_TOLERANCE_S:
            m = Mark(m.after_s, m.label, m.tick, m.bps, m.state, f"{m.why}; sampled {late} s late", m.block, late)
        marks.append(m)
    return marks


def body(fill: Fill, marks: list[Mark], asset_is_token0: bool, label: str) -> dict[str, Any]:
    """The record's ``markout`` entry for one fill."""
    return {
        "fill": fill.seq,
        "intentId": fill.intent_id,
        "buy": fill.buy,
        "assetIsToken0": asset_is_token0,
        "reference": label,
        "marks": [
            {
                "afterS": m.after_s,
                "at": m.label,
                "tick": m.tick,
                "bps": m.bps,
                "state": m.state,
                "why": m.why,
                "block": m.block,
                "lateS": m.late_s,
            }
            for m in marks
        ],
    }
