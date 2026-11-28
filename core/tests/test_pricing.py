"""The vault's price arithmetic in Python: the shared vector file is what the port computes, and
``contracts/test/PricingVectors.t.sol`` checks the same file against the Solidity library."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from daruma_core.chain import pricing as p

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "pricing_vectors.py"


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("pricing_vectors", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["pricing_vectors"] = module
    spec.loader.exec_module(module)
    return module


def test_the_shared_vector_file_is_what_the_port_computes() -> None:
    script = _script()
    out: Path = script.OUT
    assert out.read_text(encoding="utf-8") == script.render(), "run scripts/pricing_vectors.py"


def test_tick_math_matches_v4_cores_constants() -> None:
    assert p.sqrt_price_at_tick(0) == 1 << 96
    assert p.sqrt_price_at_tick(p.MIN_TICK) == 4_295_128_739
    assert p.sqrt_price_at_tick(p.MAX_TICK) == 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342
    with pytest.raises(p.InvalidTick):
        p.sqrt_price_at_tick(p.MAX_TICK + 1)


def test_prices_rise_with_the_tick() -> None:
    ticks = range(-280_000, -270_000, 97)
    prices = [p.sqrt_price_at_tick(t) for t in ticks]
    assert prices == sorted(prices) and len(set(prices)) == len(prices)


def test_a_floor_is_never_below_any_of_its_three_parts() -> None:
    base = dict(
        asset_is_token0=True,
        fee=3000,
        buy=True,
        amount_in=20 * 10**6,
        twap_tick=-276_324,
        max_slippage_bps=100,
        ref_tick=-276_200,
        max_ref_dev_bps=300,
    )
    agent = p.trade_floor(agent_min_out=10**30, ref_fresh=True, **base)  # type: ignore[arg-type]
    assert agent == 10**30
    without_ref = p.trade_floor(agent_min_out=0, ref_fresh=False, **base)  # type: ignore[arg-type]
    with_ref = p.trade_floor(agent_min_out=0, ref_fresh=True, **base)  # type: ignore[arg-type]
    assert with_ref >= without_ref > 0


def test_mul_div_refuses_what_solidity_reverts_on() -> None:
    with pytest.raises(ZeroDivisionError):
        p.mul_div(1, 1, 0)
    with pytest.raises(OverflowError):
        p.mul_div(2**256 - 1, 2, 1)
