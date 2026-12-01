"""What a decision costs in gas, read from HSK Chain (F9, PRD Q8).

Each decision's transactions are found from the book's and the vault's own events by decision id (``Committed``,
``Revealed``, the vault's ``Traded``, ``Settled`` or ``SettledUnrevealed``), and their receipts give the gas each one
used and the price it paid. Nothing comes from Daruma's own logs. A step that shares a transaction with another step is
counted once, with the first. Heartbeats and anchors are running costs, kept apart from the decisions.

Gas units are set by the contracts' code, not the chain, so units measured on a fork hold on mainnet; the price of a
unit is read from the chain the figure is for.
"""

from __future__ import annotations

import statistics
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from eth_hash.auto import keccak

from daruma_core.chain.reader import LOG_PAGE_BLOCKS, Rpc


def _topic(signature: str) -> str:
    return "0x" + keccak(signature.encode()).hex()


# the canonical signatures, checked against the compiled ABIs by tests/test_gas.py
BOOK_EVENTS = {
    "commit": "Committed(uint256,bytes32,bytes32,uint64)",
    "reveal": "Revealed(uint256,(address,bool,int24,uint16,uint32,bool),string)",
    "settle": "Settled(uint256,bool,int24,bool,int24,bool,bool,uint32,address)",
    "settle-unrevealed": "SettledUnrevealed(uint256,address)",
    "anchor": "Anchored(uint256,bytes32,uint64,uint64,bytes32)",
}
VAULT_EVENTS = {
    "swap": "Traded(uint256,address,bool,uint256,uint256,int24,uint256,uint256)",
    "heartbeat": "Heartbeat(uint64)",
}
TOPICS = {name: _topic(sig) for name, sig in {**BOOK_EVENTS, **VAULT_EVENTS}.items()}
STEP_OF = {topic: name for name, topic in TOPICS.items()}
DECISION_STEPS = ("commit", "reveal", "swap", "settle")
RUNNING = ("heartbeat", "anchor")


@dataclass(frozen=True)
class Step:
    """One step of a decision, or one running cost: the transaction that carried it and what it paid."""

    name: str
    tx: str
    block: int
    gas_used: int
    fee_wei: int
    """``gasUsed · effectiveGasPrice``: what the sender paid in HSK, in wei."""
    shared_with: str | None = None
    """The step whose transaction this one shares; its gas is counted there, not again here."""


@dataclass(frozen=True)
class Cycle:
    decision_id: int
    steps: tuple[Step, ...]

    @property
    def settled(self) -> bool:
        return any(s.name == "settle" for s in self.steps)

    @property
    def gas_used(self) -> int:
        return sum(s.gas_used for s in self.steps if s.shared_with is None)

    @property
    def fee_wei(self) -> int:
        return sum(s.fee_wei for s in self.steps if s.shared_with is None)


@dataclass(frozen=True)
class Reading:
    cycles: tuple[Cycle, ...]
    running: tuple[Step, ...]
    from_block: int
    to_block: int
    seconds: int
    """The time the blocks span, for running costs per day."""


def logs(rpc: Rpc, address: str, topics: Iterable[str], from_block: int, to_block: int) -> list[dict[str, Any]]:
    """Every log of ``address`` with one of ``topics`` between two blocks, in pages the RPC accepts, in chain order."""
    out: list[dict[str, Any]] = []
    start = from_block
    wanted = sorted(set(topics))
    while start <= to_block:
        end = min(to_block, start + LOG_PAGE_BLOCKS - 1)
        out += rpc.request(
            "eth_getLogs", [{"address": address, "topics": [wanted], "fromBlock": hex(start), "toBlock": hex(end)}]
        )
        start = end + 1
    out.sort(key=lambda log: (int(log["blockNumber"], 16), int(log["logIndex"], 16)))
    return out


def assemble(found: Sequence[Mapping[str, Any]], receipts: Mapping[str, Mapping[str, Any]]) -> tuple[
        tuple[Cycle, ...], tuple[Step, ...]]:  # fmt: skip
    """Decisions and running costs from logs in chain order and the receipts of their transactions."""
    by_id: dict[int, list[Step]] = {}
    running: list[Step] = []
    first_step_of_tx: dict[str, str] = {}
    for log in found:
        name = STEP_OF.get(str(log["topics"][0]).lower())
        if name is None:
            continue
        if name == "settle-unrevealed":
            name = "settle"
        tx = str(log["transactionHash"]).lower()
        r = receipts[tx]
        if r.get("status") != "0x1":
            continue
        shared = first_step_of_tx.get(tx)
        gas = int(r["gasUsed"], 16)
        price = int(r.get("effectiveGasPrice") or r.get("gasPrice") or "0x0", 16)
        step = Step(name, tx, int(log["blockNumber"], 16), 0 if shared else gas, 0 if shared else gas * price, shared)
        first_step_of_tx.setdefault(tx, name)
        if name in RUNNING:
            running.append(step)
        else:
            by_id.setdefault(int(log["topics"][1], 16), []).append(step)
    cycles = tuple(Cycle(i, tuple(steps)) for i, steps in sorted(by_id.items()))
    return cycles, tuple(running)


def read(rpc: Rpc, vault: str, book: str, from_block: int, to_block: int) -> Reading:
    """Every decision's steps and every running cost of ``vault`` and ``book`` between two blocks."""
    found = logs(rpc, book, (TOPICS[n] for n in BOOK_EVENTS), from_block, to_block)
    found += logs(rpc, vault, (TOPICS[n] for n in VAULT_EVENTS), from_block, to_block)
    found.sort(key=lambda log: (int(log["blockNumber"], 16), int(log["logIndex"], 16)))
    receipts: dict[str, dict[str, Any]] = {}
    for log in found:
        tx = str(log["transactionHash"]).lower()
        if tx not in receipts:
            receipts[tx] = rpc.request("eth_getTransactionReceipt", [tx])
    cycles, running = assemble(found, receipts)
    first = rpc.request("eth_getBlockByNumber", [hex(from_block), False])
    last = rpc.request("eth_getBlockByNumber", [hex(to_block), False])
    seconds = int(last["timestamp"], 16) - int(first["timestamp"], 16)
    return Reading(cycles, running, from_block, to_block, seconds)


def summary(reading: Reading) -> dict[str, Any]:
    """Per step and per settled cycle: gas units (median and largest) and fees; running costs per day."""
    settled = [c for c in reading.cycles if c.settled and {s.name for s in c.steps} >= set(DECISION_STEPS)]
    steps: dict[str, dict[str, int]] = {}
    for name in DECISION_STEPS:
        used = [s.gas_used for c in settled for s in c.steps if s.name == name and s.shared_with is None]
        if used:
            steps[name] = {"count": len(used), "median": int(statistics.median(used)), "max": max(used)}
    days = reading.seconds / 86_400 if reading.seconds > 0 else 0
    running: dict[str, dict[str, float | int]] = {}
    for name in RUNNING:
        used = [s.gas_used for s in reading.running if s.name == name and s.shared_with is None]
        if used:
            running[name] = {"count": len(used), "median": int(statistics.median(used)),
                             "perDay": round(len(used) / days, 2) if days else 0}  # fmt: skip
    per_cycle = [c.gas_used for c in settled]
    return {
        "fromBlock": reading.from_block,
        "toBlock": reading.to_block,
        "decisions": len(reading.cycles),
        "settledCycles": len(settled),
        "steps": steps,
        "cycle": {"median": int(statistics.median(per_cycle)), "max": max(per_cycle)} if per_cycle else None,
        "cycles": [
            {
                "decisionId": c.decision_id,
                "gasUsed": c.gas_used,
                "feeWei": str(c.fee_wei),
                "steps": {s.name: {"tx": s.tx, "gasUsed": s.gas_used, "sharedWith": s.shared_with} for s in c.steps},
            }
            for c in settled
        ],
        "running": running,
    }
