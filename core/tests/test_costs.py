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


def test_fee_ceilings_cover_what_the_engine_needs_at_mainnets_base_fee() -> None:
    """F12: the paper run's keeper checkpoint needed 180,321,054,943,705,956 wei at mainnet's 500 gwei against a fixed
    0.1 HSK ceiling. The engine's own arithmetic: the gas limit is the estimate times 1.25, the fee cap the base fee
    grown over six blocks after the next plus the tip; the ceiling leaves room for two 15% replacements."""
    from daruma_core.costs import MAX_FEE_CEILING_WEI, STEP_GAS, fee_ceiling_wei

    base = 500 * 10**9
    assert fee_ceiling_wei("checkpoint", base) > 180_321_054_943_705_956
    for kind, units in STEP_GAS.items():
        fee = base
        for _ in range(7):
            fee = (fee * 9 + 7) // 8
        # the engine's gas limit: the estimate with a quarter more, never below its 60,000 floor
        first = max(-(-units * 125 // 100), 60_000) * (fee + 2 * 10**9)
        assert fee_ceiling_wei(kind, base) >= first * 13_225 // 10_000, kind
        assert fee_ceiling_wei(kind, base) < MAX_FEE_CEILING_WEI, kind
    # an action not measured yet takes the largest measured step's ceiling
    largest = max(STEP_GAS, key=lambda k: STEP_GAS[k])
    assert fee_ceiling_wei("stopOut", base) == fee_ceiling_wei(largest, base)
    # at testnet's 1 gwei the same rules give a thousandth as much
    assert fee_ceiling_wei("swap", 10**9) < fee_ceiling_wei("swap", base) // 200


def test_the_kernels_cap_and_the_gateways_agree() -> None:
    import re
    from pathlib import Path

    from daruma_core.costs import MAX_FEE_CEILING_WEI
    from daruma_core.kernel.types import Policy

    engine = (Path(__file__).resolve().parents[2] / "gateway" / "src" / "engine" / "engine.ts").read_text(
        encoding="utf-8"
    )
    m = re.search(r"export const MAX_FEE_CEILING_WEI = (\d+)n \* 10n \*\* (\d+)n;", engine)
    assert m is not None
    assert int(m.group(1)) * 10 ** int(m.group(2)) == MAX_FEE_CEILING_WEI == Policy().fee_ceiling_wei
