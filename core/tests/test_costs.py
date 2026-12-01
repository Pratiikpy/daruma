"""F9: every gas figure the core prices a decision with is at least what the committed measurement shows a decision
costs (`evidence/gas/fork-133.json`, written by `tests/test_spine_fork.py` from the receipts)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from daruma_core.costs import CYCLE_OVERHEAD_UNITS, POOL_SWAP_UNITS, decision_gas_units
from daruma_core.hypotheses.backtest import GAS_PER_SWAP

EVIDENCE = Path(__file__).resolve().parents[2] / "evidence" / "gas" / "fork-133.json"


@pytest.fixture(scope="module")
def measured() -> dict[str, Any]:
    out: dict[str, Any] = json.loads(EVIDENCE.read_text(encoding="utf-8"))
    return out


def test_the_measurement_is_whole_decisions_read_from_their_receipts(measured: dict[str, Any]) -> None:
    assert measured["settledCycles"] == len(measured["cycles"]) >= 2
    for c in measured["cycles"]:
        assert set(c["steps"]) == {"commit", "reveal", "swap", "settle"}
        assert c["gasUsed"] == sum(s["gasUsed"] for s in c["steps"].values() if s["sharedWith"] is None)


def test_the_overhead_covers_every_measured_cycle_beyond_its_pool_swap(measured: dict[str, Any]) -> None:
    smallest_estimate = min(measured["quoterEstimates"])
    for c in measured["cycles"]:
        assert c["gasUsed"] - smallest_estimate <= CYCLE_OVERHEAD_UNITS, c


def test_a_decision_is_priced_above_every_measured_cycle(measured: dict[str, Any]) -> None:
    for estimate in measured["quoterEstimates"]:
        assert decision_gas_units(estimate) >= int(measured["cycle"]["max"])
    # the backtests and the twin price each entry and exit as one such decision
    assert GAS_PER_SWAP == decision_gas_units(POOL_SWAP_UNITS) >= int(measured["cycle"]["max"])
    assert max(measured["quoterEstimates"]) <= POOL_SWAP_UNITS


def test_pricing_adds_the_headroom_and_never_rounds_a_cost_down() -> None:
    assert decision_gas_units(0) == -(-CYCLE_OVERHEAD_UNITS * 12_500 // 10_000)
    assert decision_gas_units(83_001) > decision_gas_units(83_000)
    assert decision_gas_units(-5) == decision_gas_units(0)
