"""Write ``contracts/test/vectors/pricing.json``: inputs and the outputs of ``daruma_core.chain.pricing``.

``contracts/test/PricingVectors.t.sol`` checks every output against the vault's Solidity library, and
``tests/test_pricing.py`` checks the file is what this script writes, so the Python and Solidity arithmetic cannot
drift apart. Every number is a decimal string: several exceed what a JSON number holds exactly.

    uv run python scripts/pricing_vectors.py
"""

from __future__ import annotations

import json
import random
from pathlib import Path
from typing import Any

from daruma_core.chain import pricing as p

OUT = Path(__file__).resolve().parents[2] / "contracts" / "test" / "vectors" / "pricing.json"
# HSKSwap's WHSK/USDT pool sits near tick -301,656 on mainnet (WHSK is token0, 18 decimals; USDT 6): about 0.0806
TICKS = [0, 1, -1, 2, -2, 60, -60, 887_271, -887_271, 887_272, -887_272, -301_656, -276_324, 301_656, 123_456, -654_321]
FEES = [100, 500, 3000, 10_000]


def vectors(seed: int = 133) -> dict[str, Any]:
    rng = random.Random(seed)
    ticks = (
        TICKS
        + [rng.randint(-315_000, -295_000) for _ in range(20)]
        + [rng.randint(-887_272, 887_272) for _ in range(20)]
    )
    sqrt = {"tick": [str(t) for t in ticks], "out": [str(p.sqrt_price_at_tick(t)) for t in ticks]}

    conv: dict[str, list[Any]] = {"amount": [], "tick": [], "fromToken0": [], "out": []}
    for _ in range(40):
        tick = rng.choice([rng.randint(-315_000, -295_000), rng.randint(-200_000, 200_000), rng.choice(TICKS[:8])])
        amount = rng.choice([1, 10**6, 10**18, rng.randint(1, 10**30)])
        from0 = rng.random() < 0.5
        conv["amount"].append(str(amount))
        conv["tick"].append(str(tick))
        conv["fromToken0"].append(from0)
        conv["out"].append(str(p.convert(amount, p.sqrt_price_at_tick(tick), from0)))

    floor: dict[str, list[Any]] = {
        k: []
        for k in (
            "assetIsToken0",
            "fee",
            "buy",
            "amountIn",
            "agentMinOut",
            "twapTick",
            "maxSlippageBps",
            "refFresh",
            "refTick",
            "maxRefDevBps",
            "out",
        )
    }
    for _ in range(40):
        twap = rng.randint(-310_000, -300_000)
        case: dict[str, Any] = {
            "assetIsToken0": rng.random() < 0.7,
            "fee": rng.choice(FEES),
            "buy": rng.random() < 0.5,
            "amountIn": rng.choice([10**6, 20 * 10**6, rng.randint(1, 10**24)]),
            "agentMinOut": rng.choice([0, 1, rng.randint(0, 10**24)]),
            "twapTick": twap,
            "maxSlippageBps": rng.choice([0, 50, 100, 500, 9_999]),
            "refFresh": rng.random() < 0.6,
            "refTick": twap + rng.randint(-400, 400),
            "maxRefDevBps": rng.choice([0, 100, 300, 9_999]),
        }
        out = p.trade_floor(
            asset_is_token0=case["assetIsToken0"],
            fee=case["fee"],
            buy=case["buy"],
            amount_in=case["amountIn"],
            agent_min_out=case["agentMinOut"],
            twap_tick=case["twapTick"],
            max_slippage_bps=case["maxSlippageBps"],
            ref_fresh=case["refFresh"],
            ref_tick=case["refTick"],
            max_ref_dev_bps=case["maxRefDevBps"],
        )
        for k, v in {**case, "out": out}.items():
            floor[k].append(v if isinstance(v, bool) else str(v))

    exit_: dict[str, list[Any]] = {k: [] for k in ("assetIsToken0", "fee", "anchorTick", "sold", "exitSlipBps", "out")}
    limit: dict[str, list[Any]] = {k: [] for k in ("assetIsToken0", "buy", "twapTick", "impactBps", "out")}
    for _ in range(30):
        a0, fee, tick = (
            rng.random() < 0.7,
            rng.choice(FEES),
            rng.choice([rng.randint(-310_000, -300_000), *TICKS[7:11]]),
        )
        sold, slip = rng.randint(1, 10**24), rng.choice([0, 100, 250, 9_999])
        for k, v in {
            "assetIsToken0": a0,
            "fee": fee,
            "anchorTick": tick,
            "sold": sold,
            "exitSlipBps": slip,
            "out": p.exit_floor(a0, fee, tick, sold, slip),
        }.items():
            exit_[k].append(v if isinstance(v, bool) else str(v))
        buy, impact = rng.random() < 0.5, rng.choice([0, 1, 100, 10_000, 65_535])
        for k, v in {
            "assetIsToken0": a0,
            "buy": buy,
            "twapTick": tick,
            "impactBps": impact,
            "out": p.price_limit(a0, buy, tick, impact),
        }.items():
            limit[k].append(v if isinstance(v, bool) else str(v))

    stop: dict[str, list[Any]] = {
        k: []
        for k in (
            "stopLossBps",
            "trailingBps",
            "maxHolding",
            "takeProfitBps",
            "heartbeatTimeout",
            "closeOnHalt",
            "qty",
            "costQuote",
            "peakPerUnit",
            "openedAt",
            "assetIsToken0",
            "twapTick",
            "spotTick",
            "ladderStep",
            "hasAgent",
            "lastHeartbeat",
            "now",
            "out",
        )
    }
    for i in range(90):
        twap = rng.randint(-306_500, -304_500)
        spot = twap + rng.randint(-600, 600)
        qty = rng.randint(10**17, 10**21)
        a0 = rng.random() < 0.7
        value = p.value_at_tick(a0, twap, qty)
        rules = p.ExitRules(
            stop_loss_bps=rng.choice([0, 300, 500]),
            trailing_bps=rng.choice([0, 200, 400]),
            max_holding=rng.choice([0, 3_600, 86_400]),
            take_profit_bps=rng.choice([0, 300, 800]),
            heartbeat_timeout=rng.choice([0, 7_200]),
            close_on_halt=rng.random() < 0.5,
        )
        pos = p.PositionView(
            qty=qty,
            cost_quote=value * rng.randint(8_500, 12_500) // 10_000,
            peak_per_unit=rng.choice([0, value * 10**18 // qty * rng.randint(10_000, 10_800) // 10_000]),
            opened_at=1_000_000,
            reentry_after=0,
        )
        now = 1_000_000 + rng.choice([10, 10, 3_000, 4_000, 90_000])
        step, has_agent, hb = (
            rng.choice([0, 0, 0, 1, 3]),
            rng.random() < 0.9,
            rng.choice([0, now - 100, now - 100, now - 8_000]),
        )
        out = p.stop_reason(
            rules,
            pos,
            asset_is_token0=a0,
            twap_tick=twap,
            spot_sqrt=p.sqrt_price_at_tick(spot),
            ladder_step=step,
            agent="0x01" if has_agent else "0x00",
            last_heartbeat=hb,
            now=now,
        )
        row = {
            "stopLossBps": rules.stop_loss_bps,
            "trailingBps": rules.trailing_bps,
            "maxHolding": rules.max_holding,
            "takeProfitBps": rules.take_profit_bps,
            "heartbeatTimeout": rules.heartbeat_timeout,
            "closeOnHalt": rules.close_on_halt,
            "qty": qty,
            "costQuote": pos.cost_quote,
            "peakPerUnit": pos.peak_per_unit,
            "openedAt": pos.opened_at,
            "assetIsToken0": a0,
            "twapTick": twap,
            "spotTick": spot,
            "ladderStep": step,
            "hasAgent": has_agent,
            "lastHeartbeat": hb,
            "now": now,
            "out": int(out),
        }
        for k, v in row.items():
            stop[k].append(v if isinstance(v, bool) else str(v))
        del i
    return {
        "sqrt": sqrt,
        "convert": conv,
        "tradeFloor": floor,
        "exitFloor": exit_,
        "priceLimit": limit,
        "stopReason": stop,
    }


def render() -> str:
    return json.dumps(vectors(), indent=1) + "\n"


if __name__ == "__main__":
    OUT.write_text(render(), encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
