"""Many views in one request, through Multicall3's ``aggregate3`` at one block: what a pool's tick bitmap and ticks need
(dozens of small reads) without asking the public RPC dozens of times. A call that reverts comes back as ``None``, never
as a value."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from eth_abi.abi import decode, encode

from daruma_core.chain.reader import Block, Rpc, selector

MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11"
"""Deployed at the same address on HSK Chain mainnet and testnet (research/hsk/HSK_FACTS.md)."""
BATCH = 120
"""Calls per request: well under the node's call gas and response limits for the views read here."""


@dataclass(frozen=True)
class Call:
    to: str
    name: str
    args: tuple[str, ...]
    out: tuple[str, ...]
    values: tuple[Any, ...] = ()


def multicall(rpc: Rpc, calls: Sequence[Call], block: Block) -> list[tuple[Any, ...] | None]:
    """Each call's decoded result, in order, all at ``block``; ``None`` for a call that reverted."""
    results: list[tuple[Any, ...] | None] = []
    for start in range(0, len(calls), BATCH):
        chunk = calls[start : start + BATCH]
        packed = [(c.to, True, selector(c.name, c.args) + encode(list(c.args), list(c.values))) for c in chunk]
        data = selector("aggregate3", ("(address,bool,bytes)[]",)) + encode(["(address,bool,bytes)[]"], [packed])
        (answers,) = decode(["(bool,bytes)[]"], rpc.call(MULTICALL3, data, block))
        for c, (ok, raw) in zip(chunk, answers, strict=True):
            results.append(tuple(decode(list(c.out), raw)) if ok else None)
    return results
