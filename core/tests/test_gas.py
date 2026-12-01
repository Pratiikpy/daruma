"""F9: the gas a decision costs, read from events and receipts (`daruma_core.analysis.gas`)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from daruma_core.analysis.gas import BOOK_EVENTS, TOPICS, VAULT_EVENTS, Reading, assemble, summary

OUT = Path(__file__).resolve().parents[2] / "contracts" / "out"


def _canon(t: dict[str, Any]) -> str:
    if t["type"].startswith("tuple"):
        return "(" + ",".join(_canon(c) for c in t["components"]) + ")" + str(t["type"])[5:]
    return str(t["type"])


def _signatures(contract: str) -> set[str]:
    abi = json.loads((OUT / f"{contract}.sol" / f"{contract}.json").read_text(encoding="utf-8"))["abi"]
    return {e["name"] + "(" + ",".join(_canon(i) for i in e["inputs"]) + ")" for e in abi if e["type"] == "event"}


def test_every_signature_is_the_compiled_contracts_own() -> None:
    if not OUT.exists():
        pytest.skip("contracts not built")
    assert set(BOOK_EVENTS.values()) <= _signatures("DecisionBook")
    assert set(VAULT_EVENTS.values()) <= _signatures("MandateVault")


def _log(name: str, tx: str, block: int, index: int, decision: int | None = None) -> dict[str, Any]:
    topics = [TOPICS[name]] + ([hex(decision)] if decision is not None else [])
    return {"topics": topics, "transactionHash": tx, "blockNumber": hex(block), "logIndex": hex(index)}


def _receipt(gas: int, price: int = 10, ok: bool = True) -> dict[str, Any]:
    return {"gasUsed": hex(gas), "effectiveGasPrice": hex(price), "status": "0x1" if ok else "0x0"}


def test_a_cycle_is_its_four_transactions_and_running_costs_stay_apart() -> None:
    found = [
        _log("heartbeat", "0xa0", 1, 0),
        _log("commit", "0xa1", 2, 0, 7),
        _log("reveal", "0xa2", 3, 0, 7),
        _log("swap", "0xa3", 3, 1, 7),
        _log("anchor", "0xa4", 4, 0, 0),
        _log("settle", "0xa5", 9, 0, 7),
    ]
    receipts = {"0xa0": _receipt(40_000), "0xa1": _receipt(60_000), "0xa2": _receipt(90_000),
                "0xa3": _receipt(300_000), "0xa4": _receipt(70_000), "0xa5": _receipt(80_000)}  # fmt: skip
    cycles, running = assemble(found, receipts)
    (c,) = cycles
    assert c.decision_id == 7 and c.settled
    assert [s.name for s in c.steps] == ["commit", "reveal", "swap", "settle"]
    assert c.gas_used == 530_000 and c.fee_wei == 5_300_000
    assert [s.name for s in running] == ["heartbeat", "anchor"]


def test_two_steps_in_one_transaction_are_paid_for_once() -> None:
    found = [_log("commit", "0xb1", 2, 0, 3), _log("reveal", "0xb2", 4, 0, 3), _log("swap", "0xb2", 4, 1, 3),
             _log("settle", "0xb3", 9, 0, 3)]  # fmt: skip
    receipts = {"0xb1": _receipt(60_000), "0xb2": _receipt(350_000), "0xb3": _receipt(80_000)}
    (c,), _ = assemble(found, receipts)
    swap = next(s for s in c.steps if s.name == "swap")
    assert swap.shared_with == "reveal" and swap.gas_used == 0
    assert c.gas_used == 490_000


def test_a_failed_transaction_is_no_step_and_an_unrevealed_settlement_is_a_settle() -> None:
    found = [_log("commit", "0xc1", 2, 0, 5), _log("reveal", "0xc2", 3, 0, 5),
             _log("settle-unrevealed", "0xc3", 9, 0, 5)]  # fmt: skip
    receipts = {"0xc1": _receipt(60_000), "0xc2": _receipt(90_000, ok=False), "0xc3": _receipt(50_000)}
    (c,), _ = assemble(found, receipts)
    assert [s.name for s in c.steps] == ["commit", "settle"]
    # a cycle without its swap is not a full cycle: it is counted, but not in the per-cycle figures
    out = summary(Reading((c,), (), 1, 9, 86_400))
    assert out["decisions"] == 1 and out["settledCycles"] == 0 and out["cycle"] is None


def test_the_summary_gives_medians_per_step_and_running_costs_per_day() -> None:
    found, receipts = [], {}
    for i, swap_gas in enumerate((280_000, 300_000, 320_000)):
        for j, (name, gas) in enumerate((("commit", 60_000), ("reveal", 90_000), ("swap", swap_gas),
                                         ("settle", 80_000))):  # fmt: skip
            tx = f"0x{i}{j}"
            found.append(_log(name, tx, 10 * i + j + 1, 0, i))
            receipts[tx] = _receipt(gas)
    for k in range(4):
        found.append(_log("heartbeat", f"0xf{k}", 100 + k, 0))
        receipts[f"0xf{k}"] = _receipt(40_000)
    cycles, running = assemble(found, receipts)
    out = summary(Reading(cycles, running, 1, 200, 2 * 86_400))
    assert out["settledCycles"] == 3
    assert out["steps"]["swap"] == {"count": 3, "median": 300_000, "max": 320_000}
    assert out["cycle"] == {"median": 530_000, "max": 550_000}
    assert out["running"]["heartbeat"] == {"count": 4, "median": 40_000, "perDay": 2.0}
