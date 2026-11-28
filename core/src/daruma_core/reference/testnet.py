"""The reference on testnet, named plainly: testnet tokens have no market anywhere, so there is no world price to fuse.

On chain 133 the keeper writes the testnet pool's own one-hour TWAP as the reference. It keeps the vault's every rule
working (a fresh reference, bounded updates, the disagreement band against a pushed spot) and proves nothing about the
world; every screen and record that shows it says "testnet: the pool's own hour average". Mainnet always uses the
fused venues (``reference/fuse.py``).
"""

from __future__ import annotations

from dataclasses import dataclass

from daruma_core.chain.reader import Block, Rpc, mean_tick

TESTNET_CHAIN_ID = 133
WINDOW_S = 3_600
LABEL = "testnet: the pool's own hour average, not a world price"


@dataclass(frozen=True)
class TestnetReference:
    tick: int | None
    window_s: int
    label: str
    why: str


def testnet_reference(rpc: Rpc, pool: str, block: Block) -> TestnetReference:
    """The testnet pool's own average, after asking the node which chain it is: never on any other chain."""
    chain_id = int(str(rpc.request("eth_chainId", [])), 16)
    if chain_id != TESTNET_CHAIN_ID:
        raise ValueError(
            f"the node is chain {chain_id}: the pool's own average stands in for the world on testnet only"
        )
    for window in (WINDOW_S, WINDOW_S // 2, WINDOW_S // 4):
        tick = mean_tick(rpc, pool, window, block)
        if tick is not None:
            return TestnetReference(tick, window, LABEL, f"mean tick over {window} s")
    return TestnetReference(None, 0, LABEL, "the pool's history is too short for any average")
