"""PRD D1: the premium to the world and every cost, for one pool in one frame, reproducible from the frame alone.

The synthetic frame is built so every figure can be worked out by hand; the recorded frame is recomputed here with
plain arithmetic, independently of the module, from the raw integers the recorder wrote.
"""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from daruma_core.evidence.store import read_day
from daruma_core.execution.__main__ import main
from daruma_core.execution.pool import THIN_IMPACT_BPS, action, pool_costs, pool_mid

Q96 = 2**96
EVIDENCE = Path(__file__).resolve().parents[2] / "evidence" / "raw" / "177" / "2026-11-28.jsonl.xz"


def sqrt_x96(price_usdt_per_asset: Decimal) -> int:
    """sqrtPriceX96 for an asset (token0, 18 decimals) against USDT (token1, 6 decimals)."""
    raw = price_usdt_per_asset * Decimal(10) ** 6 / Decimal(10) ** 18
    return int(raw.sqrt() * Q96)


def frame(*, at: int = 1_800_000_000_000, mid: str = "0.08", world: str = "0.0810", buy_out: int, sell_out: int,
          state: str = "ok", tick: int = -301_586, twap450: int = -301_500, gas: int = 100_000,
          gas_price: int = 500_000_000_000) -> dict[str, Any]:  # fmt: skip
    ref = {"snapshot": {"pool": {"asset_decimals": "18", "asset_is_token0": True, "quote_decimals": "6"},
                        "result": {"mid": world, "state": state, "why": "4 agreeing venues"}}}  # fmt: skip
    return {
        "atMs": str(at), "block": {"number": "30782354"}, "hash": "f" * 64, "gasPriceWei": str(gas_price),
        "pools": [{"world": "HSK", "pool": "0x4ff5", "fee": "3000", "sqrtPriceX96": str(sqrt_x96(Decimal(mid))),
                   "tick": str(tick), "twap": {"300": str(twap450), "450": str(twap450)},
                   "buy": {"ok": True, "in": "20000000", "out": str(buy_out), "gas": str(gas)},
                   "sell": {"ok": True, "in": str(buy_out), "out": str(sell_out), "gas": str(gas)}}],
        "references": {"HSK": ref},
    }  # fmt: skip


def test_figures_by_hand() -> None:
    # pool mid 0.08; buying 20 USDT pays 0.3% fee and 0.2% impact: price 0.08 * 1.005 = 0.0804
    out = int(Decimal(20) / Decimal("0.0804") * Decimal(10) ** 18)
    # selling that amount back receives 0.5% below mid
    back = int(Decimal(out) / Decimal(10) ** 18 * Decimal("0.08") * Decimal("0.995") * 10**6)
    c = pool_costs(frame(buy_out=out, sell_out=back), "HSK", [], max_slippage_bps=100)
    assert abs(c.pool_mid - Decimal("0.08")) < Decimal("1e-12")
    assert c.premium_bps.quantize(Decimal("0.01")) == Decimal("-123.46")  # (0.08 - 0.081) / 0.081
    assert c.buy.fee_bps == 30 and abs(c.buy.impact_bps - 20) < Decimal("0.01")
    assert abs(c.sell.impact_bps - 20) < Decimal("0.1")
    # gas, priced as a whole decision (daruma_core.costs): (980,000 + 100,000) x 1.25 = 1,350,000 units x 500 gwei
    # = 0.675 HSK at 0.081 = 0.054675 USDT on 20 USDT = 27.3375 bps
    assert abs(c.buy.gas_bps - Decimal("27.3375")) < Decimal("0.01")
    # buy at 0.0804, world 0.0810: +74.627 bps; less the sell leg (50) and gas on 20.00 in and on what the sell returns
    gas_sell = Decimal("0.054675") / (Decimal(back) / 10**6) * 10_000
    assert abs(c.edge_buy_bps - (Decimal("74.626865") - 50 - Decimal("27.3375") - gas_sell)) < Decimal("0.1")
    assert c.sandwich_bps == 100 - c.buy.impact_bps
    assert c.edge_buy_worst_bps == c.edge_buy_bps - c.sandwich_bps
    legs = c.buy.fee_bps + c.buy.impact_bps + c.sell.fee_bps + c.sell.impact_bps
    assert c.round_trip_bps == legs + c.buy.gas_bps + c.sell.gas_bps


def test_pool_mid_both_orders() -> None:
    p = Decimal("1640.5")
    as0 = pool_mid(sqrt_x96(p), True, 18, 6)
    assert abs(as0 - p) / p < Decimal("1e-12")
    # the same pool seen with the asset as token1: invert
    raw1 = Decimal(10) ** 18 / (p * Decimal(10) ** 6)
    s = int(raw1.sqrt() * Q96)
    assert abs(pool_mid(s, False, 18, 6) - p) / p < Decimal("1e-12")


def test_cause_labels_follow_their_rules() -> None:
    out = int(Decimal(20) / Decimal("0.08028") * Decimal(10) ** 18)  # fee and 5 bps of impact: not thin
    back = int(Decimal(out) / Decimal(10) ** 18 * Decimal("0.0796") * 10**6)
    assert pool_costs(frame(buy_out=out, sell_out=back), "HSK", [], max_slippage_bps=100).cause == "unknown"
    c = pool_costs(frame(buy_out=out, sell_out=back, state="degraded"), "HSK", [], max_slippage_bps=100)
    assert c.cause.startswith("world price uncertain (degraded")
    c = pool_costs(frame(buy_out=out, sell_out=back, twap450=-301_586), "HSK", [], max_slippage_bps=100)
    assert c.cause == "stale pool: no swap moved it in the last 450 s"
    thin = int(Decimal(20) / (Decimal("0.08") * (1 + (THIN_IMPACT_BPS + 30) / 10_000)) * Decimal(10) ** 18)
    c = pool_costs(frame(buy_out=thin, sell_out=back), "HSK", [], max_slippage_bps=100)
    assert c.cause.startswith("thin liquidity")
    then = frame(at=1_800_000_000_000 - 240_000, world="0.0800", buy_out=out, sell_out=back)
    c = pool_costs(frame(buy_out=out, sell_out=back), "HSK", [then, {"gap": True}], max_slippage_bps=100)
    assert c.cause == "world moved: 125 bps in 240 s, pool has not followed"
    moved = frame(at=1_800_000_000_000 - 240_000, world="0.0800", tick=-301_700, buy_out=out, sell_out=back)
    assert pool_costs(frame(buy_out=out, sell_out=back), "HSK", [moved], max_slippage_bps=100).cause == "unknown"


def test_action_trades_only_a_surviving_hypothesis() -> None:
    out = int(Decimal(20) / Decimal("0.0790") * Decimal(10) ** 18)  # bought 2.5% under the world
    back = int(Decimal(out) / Decimal(10) ** 18 * Decimal("0.0796") * 10**6)
    c = pool_costs(frame(mid="0.0788", buy_out=out, sell_out=back), "HSK", [], max_slippage_bps=100)
    assert c.edge_buy_bps > 0
    assert action(c, None) == "watch" and action(c, "killed") == "watch" and action(c, "survived") == "trade"
    # pool and world agree at 0.08; the quotes pay 0.5% each way: no gap to pay for anything
    flat_out = int(Decimal(20) / Decimal("0.0804") * Decimal(10) ** 18)
    flat_back = int(Decimal(flat_out) / Decimal(10) ** 18 * Decimal("0.0796") * 10**6)
    flat = pool_costs(
        frame(world="0.0800", mid="0.0800", buy_out=flat_out, sell_out=flat_back), "HSK", [], max_slippage_bps=100
    )
    assert flat.edge_buy_bps < 0 and flat.edge_sell_bps < 0
    assert action(flat, "survived") == "stand down"


def test_a_failed_quote_is_refused_not_costed() -> None:
    f = frame(buy_out=1, sell_out=1)
    f["pools"][0]["buy"]["ok"] = False
    f["pools"][0]["buy"]["revert"] = "SPL"
    with pytest.raises(ValueError, match="recorded quotes failed"):
        pool_costs(f, "HSK", [], max_slippage_bps=100)


def test_a_recorded_frame_reproduces_by_plain_arithmetic(capsys: pytest.CaptureFixture[str]) -> None:
    frames = [f for f in read_day(EVIDENCE).records if "pools" in f and "atMs" in f]
    f = frames[-1]
    for pool in f["pools"]:
        world = pool["world"]
        snap = f["references"][world]["snapshot"]
        ad, qd = int(snap["pool"]["asset_decimals"]), int(snap["pool"]["quote_decimals"])
        token0 = str(snap["pool"]["asset_is_token0"]).lower() == "true"
        raw = (int(pool["sqrtPriceX96"]) / 2**96) ** 2
        mid = raw * 10**ad / 10**qd if token0 else 10**ad / 10**qd / raw
        world_mid = float(snap["result"]["mid"])
        buy_price = (int(pool["buy"]["in"]) / 10**qd) / (int(pool["buy"]["out"]) / 10**ad)
        c = pool_costs(f, world, frames[:-1], max_slippage_bps=100)
        assert abs(float(c.premium_bps) - (mid - world_mid) / world_mid * 1e4) < 1e-6
        assert abs(float(c.buy.price) - buy_price) / buy_price < 1e-9
        assert abs(float(c.buy.fee_bps + c.buy.impact_bps) - max(30.0, (buy_price - mid) / mid * 1e4)) < 1e-6
    assert main([str(EVIDENCE.parent), "--at", str(int(f["atMs"]))]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert {p["world"] for p in printed} == {p["world"] for p in f["pools"]}
    assert all(p["maxSlippageBps"] == 100 and p["block"] == int(f["block"]["number"]) for p in printed)
