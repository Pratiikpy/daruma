"""One evidence frame: what Daruma could see of the market at one block, read pinned to that block by its hash.

For each pool: the price and tick from ``slot0``, the liquidity in range, the average tick over 300 and 450 seconds,
and HSKSwap's QuoterV2 quotes at the agent's trade size in both directions. For each pool's asset, the other DEXs' pairs
(``chain/v2.py``, PRD W4): reserves, fee, paused state and the output at the same trade size both ways, by each venue's
own integer math. The arbitrage at that block: every direction between HSKSwap's pool and those pairs, sized exactly
(``execution/arb.py``), with the gas an arbitrage costs priced in the quote token. For each asset the venues quote: the
fused
world price with every venue's raw answer and APRO's check (``reference/snapshot.py``, so a frame's world price
recomputes from the frame itself). And the gas price. A source that cannot be read is recorded as missing with why;
it never stops the frame.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from daruma_core.chain.quote import quote_exact_input
from daruma_core.chain.reader import POOL_VIEWS, ChainError, Reverted, Rpc, call_view, mean_tick
from daruma_core.chain.v2 import Pair, pairs_for
from daruma_core.chain.v3 import read_pool
from daruma_core.execution.arb import peak
from daruma_core.hashing import content_hash
from daruma_core.reference import snapshot, venues
from daruma_core.reference.assets import WorldPool, world_pool
from daruma_core.reference.fuse import fuse

WINDOWS = (300, 450)
TRADE_QUOTE = Decimal(20)
"""The agent's trade size in USDT: the first mandate's largest trade (``Deploy.initialMandate``)."""


@dataclass(frozen=True)
class PoolSpec:
    pool: str
    asset: str
    quote: str


MAINNET_POOLS = (
    PoolSpec("0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
             "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"),
    PoolSpec("0xb92b79ed6b370D5cFee2E14B1D0983C258304C16", "0xefd4bC9afD210517803f293ABABd701CaeeCdfd0",
             "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"),
    PoolSpec("0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A", "0x6119ca49a79f5825c8b345f8d7ac36b272565b14",
             "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"),
)  # fmt: skip
"""HSKSwap's three tradeable pools (research/hsk/HSK_FACTS.md), each identified again on chain at every frame."""


def _missing(error: Exception) -> dict[str, str]:
    return {"missing": f"{type(error).__name__}: {error}"}


def pool_part(
    rpc: Rpc, chain_id: int, spec: PoolSpec, at: str, quote_decimals: int
) -> tuple[dict[str, Any], WorldPool]:
    """One pool at block ``at``."""
    wp = world_pool(rpc, spec.pool, spec.asset, spec.quote, at)
    out: dict[str, Any] = {"pool": spec.pool, "asset": spec.asset, "world": wp.asset, "why": wp.why}
    try:
        s0 = call_view(rpc, spec.pool, "slot0", *POOL_VIEWS["slot0"], (), at)
        (liquidity,) = call_view(rpc, spec.pool, "liquidity", (), ("uint128",), (), at)
        (fee,) = call_view(rpc, spec.pool, "fee", (), ("uint24",), (), at)
        out.update({"sqrtPriceX96": int(s0[0]), "tick": int(s0[1]), "liquidity": int(liquidity), "fee": int(fee),
                    "twap": {str(w): mean_tick(rpc, spec.pool, w, at) for w in WINDOWS}})  # fmt: skip
        size = int(TRADE_QUOTE * 10**quote_decimals)
        buy = quote_exact_input(rpc, chain_id, spec.quote, spec.asset, int(fee), size, int(s0[0]), at)
        out["buy"] = {"in": size, "out": buy.amount_out, "impactBps": buy.impact_bps, "ok": buy.ok,
                      "revert": buy.revert, "gas": buy.gas_estimate}  # fmt: skip
        if buy.ok and buy.amount_out > 0:
            sell = quote_exact_input(rpc, chain_id, spec.asset, spec.quote, int(fee), buy.amount_out, int(s0[0]), at)
            out["sell"] = {"in": buy.amount_out, "out": sell.amount_out, "impactBps": sell.impact_bps, "ok": sell.ok,
                           "revert": sell.revert, "gas": sell.gas_estimate}  # fmt: skip
    except (ChainError, Reverted) as error:
        out.update(_missing(error))
    return out, wp


def venues_part(rpc: Rpc, chain_id: int, spec: PoolSpec, at: str, quote_decimals: int) -> list[dict[str, Any]]:
    """The other DEXs' pairs for the pool's asset against the same quote token, at block ``at``."""
    size = int(TRADE_QUOTE * 10**quote_decimals)
    out: list[dict[str, Any]] = []
    for p in pairs_for(rpc, chain_id, spec.asset, spec.quote, at):
        if not isinstance(p, Pair):
            venue, why = p
            out.append({"venue": venue.name, "asset": spec.asset, "missing": why})
            continue
        bought = p.amount_out(size, spec.quote)
        out.append({
            "venue": p.venue.name, "kind": p.venue.kind, "pair": p.pair, "asset": spec.asset,
            "token0": p.token0, "token1": p.token1, "reserve0": p.reserve0, "reserve1": p.reserve1,
            "feeBps": p.fee_bps, "paused": p.paused,
            "buy": {"in": size, "out": bought},
            "sell": {"in": bought, "out": p.amount_out(bought, spec.asset)},
        })  # fmt: skip
    return out


def arb_part(rpc: Rpc, chain_id: int, pools: tuple[PoolSpec, ...], at: str, gas_price_wei: int) -> dict[str, Any]:
    """Every direction between each pool and the other DEXs' pairs for its asset, sized exactly, at block ``at``."""
    from daruma_core.arbitrage.plan import venues_for
    from daruma_core.arbitrage.run import ARB_GAS_UNITS, max_in, wei_in_quote

    directions: list[dict[str, Any]] = []
    missing: dict[str, str] = {}
    for spec in pools:
        try:
            pool = read_pool(rpc, spec.pool, at)
            venues = venues_for(rpc, chain_id, pool, spec.asset, spec.quote, at)
            cap = max_in(rpc, spec.quote, at)
        except (ChainError, Reverted, ValueError) as error:
            missing[spec.pool] = f"{type(error).__name__}: {error}"
            continue
        for a in venues:
            for b in venues:
                if a is b:
                    continue
                x, gross = peak(a.buy, b.sell, cap)
                directions.append({"asset": spec.asset, "buy": a.name, "buyPool": a.pool, "sell": b.name,
                                   "sellPool": b.pool, "amountIn": x, "gross": gross})  # fmt: skip
    try:
        gas_quote = wei_in_quote(rpc, chain_id, pools[0].pool, ARB_GAS_UNITS * gas_price_wei, at, pools[0].quote)
    except (ChainError, Reverted, ValueError) as error:
        missing["gas"] = f"{type(error).__name__}: {error}"
        gas_quote = None
    best = max(directions, key=lambda d: d["gross"], default=None)
    out: dict[str, Any] = {"gasUnits": ARB_GAS_UNITS, "gasQuote": gas_quote, "directions": directions,
                           "best": best if best is not None and best["gross"] > 0 else None}  # fmt: skip
    if missing:
        out["missing"] = missing
    return out


def reference_part(rpc: Rpc, at: str, now_ms: int, wp: WorldPool) -> dict[str, Any]:
    """The world price for the pool's asset: every venue's answer, the fusion, APRO's round."""
    if wp.asset is None or wp.form is None:
        return {"missing": wp.why}
    try:
        books, failed = venues.read_all(asset=wp.asset)
        ref = fuse(books, now_ms, TRADE_QUOTE, "BUY")
        apro = snapshot.read_apro(rpc, at, now_ms // 1000, ref.mid, wp.asset)
        snap, _ref, h = snapshot.take(books, failed, apro, now_ms, TRADE_QUOTE, "BUY", wp.form, asset=wp.asset)
    except Exception as error:  # a reference that cannot be built is a missing source, never a missing frame
        return _missing(error)
    return {"hash": h, "snapshot": snap}


def build(rpc: Rpc, chain_id: int, pools: tuple[PoolSpec, ...] = MAINNET_POOLS) -> dict[str, Any]:
    """A frame at the latest block."""
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    at: str = head["hash"]
    now_ms = time.time_ns() // 1_000_000
    frame: dict[str, Any] = {
        "atMs": now_ms,
        "chainId": chain_id,
        "block": {"number": int(head["number"], 16), "hash": at, "timestamp": int(head["timestamp"], 16)},
        "gasPriceWei": int(rpc.request("eth_gasPrice", []), 16),
        "pools": [],
        "venues": [],
        "references": {},
    }
    for spec in pools:
        (decimals,) = call_view(rpc, spec.quote, "decimals", (), ("uint8",), (), at)
        part, wp = pool_part(rpc, chain_id, spec, at, int(decimals))
        frame["pools"].append(part)
        frame["venues"].extend(venues_part(rpc, chain_id, spec, at, int(decimals)))
        if wp.asset is not None and wp.asset not in frame["references"]:
            frame["references"][wp.asset] = reference_part(rpc, at, now_ms, wp)
    frame["arb"] = arb_part(rpc, chain_id, pools, at, frame["gasPriceWei"])
    frame["hash"] = content_hash(frame)
    return frame
