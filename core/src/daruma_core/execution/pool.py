"""Premium to the world and every cost of trading it, for one HSKSwap pool in one recorded frame (PRD D1).

Each figure is computed only from what the recorder wrote (``evidence/raw``), so anyone holding the frame can reproduce
it (``python -m daruma_core.execution <frames dir>``):

- **premium**: the pool's own mid price (from ``sqrtPriceX96``) against the fused world mid, in basis points; negative
  means HSKSwap is cheaper than the world;
- **leg costs**: what the recorded quotes at the trading size actually pay against the pool's mid: the LP fee (the
  pool's fee tier) and the price impact, apart;
- **gas**: priced as the decision spine prices it (three times the quoter's estimate, at least 200,000 units: commit,
  reveal, swap), at the frame's gas price, valued at HSK's world price, since gas is paid in HSK on every pool;
- **edge after costs**, both ways: buying at the quoted price and selling back once the pool reaches the world pays the
  sell leg and gas twice; the reverse for selling a holding and buying it back;
- **a sandwich bound**: the vault's minimum output sits the mandate's ``maxSlippageBps`` below the fee-adjusted TWAP
  price, so a third party front-running the swap can take at most that allowance less the impact the quote already
  pays. It is a worst case, not an expected cost, so each edge is given twice: after the expected costs, and after the
  expected costs and the whole bound;
- **cause**: a label for why the gap exists, from rules on this frame and the frames before it, never a guess:
  world price uncertain, stale pool, thin liquidity, world moved, or unknown.

The round-trip arithmetic (``net_edge_bps``) is the copied cost model's; the inputs are HSKSwap's.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict, dataclass
from decimal import Decimal, getcontext
from typing import Any

from daruma_core.costs import decision_gas_units

getcontext().prec = 50

BPS = Decimal(10_000)
THIN_IMPACT_BPS = Decimal(10)
"""Impact at the trading size above which the pool is called thin."""
WORLD_MOVE_BPS = Decimal(50)
WORLD_MOVE_WINDOW_MS = 300_000
"""The world moving this much in this window while the pool does not is called "world moved"."""
STALE_POOL_WINDOW_S = "450"
"""The longest TWAP window the recorder reads: spot equal to it means no swap moved the pool in that window."""


@dataclass(frozen=True)
class Leg:
    price: Decimal
    """USDT per asset actually paid or received at the trading size."""
    fee_bps: Decimal
    impact_bps: Decimal
    gas_bps: Decimal


@dataclass(frozen=True)
class PoolCosts:
    pool: str
    world: str
    block: int
    at_ms: int
    frame: str
    size_quote: Decimal
    world_mid: Decimal
    world_state: str
    pool_mid: Decimal
    premium_bps: Decimal
    buy: Leg
    sell: Leg
    sandwich_bps: Decimal
    round_trip_bps: Decimal
    edge_buy_bps: Decimal
    """Buy at the quote, sell back once the pool meets the world, after the fees, impact and gas of both legs."""
    edge_sell_bps: Decimal
    """Sell a holding at the quote, buy back once the pool meets the world."""
    edge_buy_worst_bps: Decimal
    """The same, if a sandwich took the whole slippage allowance on the entry."""
    edge_sell_worst_bps: Decimal
    cause: str
    causes: tuple[str, ...]

    def view(self) -> dict[str, Any]:
        return {k: (str(v) if isinstance(v, Decimal) else v) for k, v in asdict(self).items()}


def _dec(x: Any) -> Decimal:
    return Decimal(str(x))


def pool_mid(sqrt_price_x96: int, asset_is_token0: bool, asset_decimals: int, quote_decimals: int) -> Decimal:
    """USDT per asset at the pool's current price."""
    raw = (Decimal(sqrt_price_x96) / Decimal(2**96)) ** 2  # token1 per token0, in base units
    if asset_is_token0:
        return raw * Decimal(10) ** asset_decimals / Decimal(10) ** quote_decimals
    return Decimal(10) ** asset_decimals / Decimal(10) ** quote_decimals / raw


def gas_quote(gas_units: int, gas_price_wei: int, hsk_mid: Decimal) -> Decimal:
    """One decision's gas in USDT, priced as the spine prices it (``daruma_core.costs``): ``gas_units`` is the
    quoter's estimate for the pool's swap."""
    return Decimal(decision_gas_units(gas_units) * gas_price_wei) / Decimal(10) ** 18 * hsk_mid


def _bps(a: Decimal, b: Decimal) -> Decimal:
    return (a - b) / b * BPS


def causes_of(frame: dict[str, Any], pool: dict[str, Any], history: Sequence[dict[str, Any]], impact_bps: Decimal,
              pool_tick_move: int | None) -> tuple[str, ...]:  # fmt: skip
    """Every label whose rule holds, most decisive first."""
    world = pool["world"]
    snap = frame["references"][world]["snapshot"]
    out: list[str] = []
    state = str(snap["result"]["state"])
    if state != "ok":
        out.append(f"world price uncertain ({state}: {snap['result']['why']})")
    twap = pool.get("twap") or {}
    if STALE_POOL_WINDOW_S in twap and str(twap[STALE_POOL_WINDOW_S]) == str(pool["tick"]):
        out.append(f"stale pool: no swap moved it in the last {STALE_POOL_WINDOW_S} s")
    if impact_bps >= THIN_IMPACT_BPS:
        out.append(f"thin liquidity: {impact_bps.quantize(Decimal('0.1'))} bps of impact at this size")
    at = int(frame["atMs"])
    earlier = [
        h for h in history if at - WORLD_MOVE_WINDOW_MS <= int(h["atMs"]) < at and world in h.get("references", {})
    ]
    if earlier:
        then = _dec(earlier[0]["references"][world]["snapshot"]["result"]["mid"])
        now = _dec(snap["result"]["mid"])
        moved = _bps(now, then)
        if abs(moved) >= WORLD_MOVE_BPS and (pool_tick_move is None or pool_tick_move == 0):
            out.append(
                f"world moved: {moved.quantize(Decimal('1'))} bps in {(at - int(earlier[0]['atMs'])) // 1000} s, "
                "pool has not followed"
            )
    return tuple(out) or ("unknown",)


def pool_costs(frame: dict[str, Any], world: str, history: Sequence[dict[str, Any]], *,
               max_slippage_bps: int) -> PoolCosts:  # fmt: skip
    """The figures for the pool that follows ``world`` (HSK, ETH or BTC) in ``frame``. ``history`` holds the frames
    recorded before it (any order, gap markers skipped); ``max_slippage_bps`` is the mandate's allowance."""
    pool = next(p for p in frame["pools"] if p.get("world") == world)
    snap = frame["references"][world]["snapshot"]
    shape = snap["pool"]
    asset_is_token0 = str(shape["asset_is_token0"]).lower() == "true"
    ad, qd = int(shape["asset_decimals"]), int(shape["quote_decimals"])
    world_mid = _dec(snap["result"]["mid"])
    hsk_mid = _dec(frame["references"]["HSK"]["snapshot"]["result"]["mid"])
    mid = pool_mid(int(pool["sqrtPriceX96"]), asset_is_token0, ad, qd)
    fee_bps = Decimal(int(pool["fee"])) / Decimal(100)
    gas_price = int(frame["gasPriceWei"])

    buy, sell = pool["buy"], pool["sell"]
    if not (buy["ok"] and sell["ok"]):
        raise ValueError(f"{world}: the recorded quotes failed ({buy.get('revert') or sell.get('revert')})")
    q_in = Decimal(int(buy["in"])) / Decimal(10) ** qd
    a_out = Decimal(int(buy["out"])) / Decimal(10) ** ad
    buy_price = q_in / a_out
    a_in = Decimal(int(sell["in"])) / Decimal(10) ** ad
    q_out = Decimal(int(sell["out"])) / Decimal(10) ** qd
    sell_price = q_out / a_in

    buy_cost = (buy_price - mid) / mid * BPS  # paid above mid: fee plus impact, in bps of mid
    sell_cost = (mid - sell_price) / mid * BPS  # received below mid
    gas_b = gas_quote(int(buy.get("gas") or 0), gas_price, hsk_mid) / q_in * BPS
    gas_s = gas_quote(int(sell.get("gas") or 0), gas_price, hsk_mid) / q_out * BPS
    b = Leg(buy_price, fee_bps, max(Decimal(0), buy_cost - fee_bps), gas_b)
    s = Leg(sell_price, fee_bps, max(Decimal(0), sell_cost - fee_bps), gas_s)
    sandwich = max(Decimal(0), Decimal(max_slippage_bps) - b.impact_bps)
    round_trip = buy_cost + sell_cost + gas_b + gas_s

    # buy now, sell when the pool reaches the world: the gain to the world, less the sell leg and both gases
    edge_buy = _bps(world_mid, buy_price) - sell_cost - gas_b - gas_s
    # sell now, buy back when the pool reaches the world
    edge_sell = _bps(sell_price, world_mid) - buy_cost - gas_b - gas_s

    # gap markers and any line without a time or pools are not frames
    before = sorted((h for h in history if "atMs" in h and "pools" in h), key=lambda h: int(h["atMs"]))
    prior = [h for h in before if int(h["atMs"]) < int(frame["atMs"])]
    move = None
    if prior:
        last = next((p for p in prior[-1].get("pools", []) if p.get("world") == world), None)
        move = None if last is None else int(pool["tick"]) - int(last["tick"])
    causes = causes_of(frame, pool, prior, b.impact_bps, move)
    return PoolCosts(
        pool=str(pool["pool"]), world=world, block=int(frame["block"]["number"]), at_ms=int(frame["atMs"]),
        frame=str(frame.get("hash", "")), size_quote=q_in, world_mid=world_mid,
        world_state=str(snap["result"]["state"]),
        pool_mid=mid, premium_bps=_bps(mid, world_mid), buy=b, sell=s, sandwich_bps=sandwich,
        round_trip_bps=round_trip, edge_buy_bps=edge_buy, edge_sell_bps=edge_sell,
        edge_buy_worst_bps=edge_buy - sandwich, edge_sell_worst_bps=edge_sell - sandwich,
        cause=causes[0], causes=causes,
    )  # fmt: skip


def action(costs: PoolCosts, hypothesis_outcome: str | None) -> str:
    """What the spread watch shows: trade only where the edge after expected costs is positive and a registered
    hypothesis for it has survived (PRD T2'); watch where it is positive but nothing has proven it; stand down
    otherwise. The worst case is shown beside it, never hidden."""
    if max(costs.edge_buy_bps, costs.edge_sell_bps) <= 0:
        return "stand down"
    return "trade" if hypothesis_outcome == "survived" else "watch"
