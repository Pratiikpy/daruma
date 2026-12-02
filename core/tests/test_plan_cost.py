"""X6 (PRD T9): an owner's rule's cost against the reference and against one swap. The arithmetic is checked on cases
whose answer is known by hand, and held to a fixture the app's rule card must reproduce to the unit
(``app/test/fixture/plan-cost.json``, read by ``app/test/unit/plan-cost.test.ts``)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from daruma_core.chain.pricing import asset_for_quote, value_at_tick
from daruma_core.rules.cost import OneSwap, PlanCost, PlanFill, bps, plan_cost

FIXTURE = Path(__file__).resolve().parents[2] / "app" / "test" / "fixture" / "plan-cost.json"
TICK = -42_101
USDT = 10**18


def fill(amount_in: int, amount_out: int, tick: int = TICK, gas: int = 0, block: int = 100) -> PlanFill:
    return PlanFill(block, "0x" + "ab" * 32, amount_in, amount_out, tick, gas)


def test_a_fill_at_the_reference_price_costs_only_its_gas() -> None:
    out = asset_for_quote(False, TICK, 2 * USDT)
    c = plan_cost(True, False, (fill(2 * USDT, out, gas=1_000),), OneSwap(99, out, "quoted"))
    rounding = 2 * USDT - value_at_tick(False, TICK, out)
    assert 0 <= rounding <= 10**6, "the asset bought at the reference is worth what was paid, to rounding"
    assert c.vs_reference == 1_000 + rounding
    assert c.vs_one_swap == 0, "the same amount out as one swap, and one fill's gas: nothing saved, nothing lost"


def test_slices_that_beat_one_swap_save_the_difference_less_the_extra_gas() -> None:
    piece = asset_for_quote(False, TICK, USDT)
    fills = (fill(USDT, piece, gas=500, block=100), fill(USDT, piece, gas=500, block=200))
    one = OneSwap(99, 2 * piece - 10**15, "quoted")  # one swap would have moved the price and bought less
    c = plan_cost(True, False, fills, one)
    assert c.vs_one_swap == value_at_tick(False, TICK, 10**15) - 500, "the extra asset at the reference, less one gas"
    assert c.spent == 2 * USDT and c.received == 2 * piece and c.gas_quote == 1_000


def test_a_sell_is_valued_on_the_asset_given() -> None:
    asset = 3 * 10**18
    worth = value_at_tick(False, TICK, asset)
    c = plan_cost(False, False, (fill(asset, worth - 7, gas=3),), OneSwap(99, worth - 9, "quoted"))
    assert c.vs_reference == 7 + 3
    assert c.vs_one_swap == 2 - 0, "two more quote units than one swap, and one fill's gas either way"


def test_a_pool_that_could_not_take_it_at_once_has_no_one_swap_figure() -> None:
    c = plan_cost(True, False, (fill(USDT, 1),), OneSwap(99, None, "the pool could not take the whole amount"))
    assert c.vs_one_swap is None and c.vs_one_swap_bps is None
    assert c.plain()["oneSwap"]["amountOut"] is None


def test_no_fills_is_refused() -> None:
    with pytest.raises(ValueError):
        plan_cost(True, False, (), OneSwap(1, 1, ""))


BPS_CASES = [(1, 3, "3333.33"), (-5, 10_000, "-5.00"), (1, 20_000, "0.50"), (3, 20_000, "1.50"), (0, 0, "0.00"),
             (-1, 20_000, "-0.50"), (-1, 2_000_000, "0.00"), (-3, 2_000_000, "-0.02")]  # fmt: skip


@pytest.mark.parametrize(("part", "whole", "want"), BPS_CASES)
def test_basis_points_round_half_to_even(part: int, whole: int, want: str) -> None:
    assert bps(part, whole) == want


def cases() -> list[tuple[str, PlanCost]]:
    p = asset_for_quote(False, TICK, USDT)
    q = asset_for_quote(True, 42_101, 4 * USDT)
    return [
        ("buy, two fills, beats one swap", plan_cost(True, False, (
            fill(USDT, p - 10**14, TICK, 3_000_000_000_000, 100),
            fill(USDT, p - 2 * 10**14, TICK - 30, 2_900_000_000_000, 160),
        ), OneSwap(99, 2 * p - 9 * 10**14, "quoted"))),
        ("buy, token0 asset, one swap impossible", plan_cost(True, True, (
            fill(4 * USDT, q - 12345, 42_101, 777, 50),), OneSwap(49, None, "the pool could not take it"))),
        ("sell, three fills", plan_cost(False, False, tuple(
            fill(10**18, value_at_tick(False, TICK + i * 7, 10**18) - 1_000 * (i + 1), TICK + i * 7, 11 * (i + 1),
                 10 + i)
            for i in range(3)), OneSwap(9, 3 * value_at_tick(False, TICK, 10**18) - 9_000, "quoted"))),
    ]  # fmt: skip


def as_fixture() -> list[dict[str, object]]:
    out = []
    for name, c in cases():
        out.append({"name": name, "buy": c.buy, "assetIsToken0": name.find("token0") >= 0,
                    "fills": [{"block": f.block, "tx": f.tx, "amountIn": str(f.amount_in),
                               "amountOut": str(f.amount_out), "refTick": f.ref_tick, "gasQuote": str(f.gas_quote)}
                              for f in c.fills],
                    "oneSwap": c.plain()["oneSwap"], "want": c.plain()})  # fmt: skip
    return out


def test_the_app_reproduces_these_figures_from_the_same_inputs() -> None:
    """The fixture is the contract between the two implementations; regenerate it only on purpose."""
    assert json.loads(FIXTURE.read_text(encoding="utf-8")) == as_fixture()


if __name__ == "__main__":  # python tests/test_plan_cost.py writes the fixture
    FIXTURE.write_text(json.dumps(as_fixture(), indent=2) + "\n", encoding="utf-8", newline="\n")
