"""The best arbitrage at one block (AR4): for every asset the vault has listed, HSKSwap's pool and the other DEXs' pairs
for it, sized exactly (``execution/arb.py``) in every direction, with each leg in the form ``ArbExecutor`` takes."""

from __future__ import annotations

from dataclasses import dataclass

from daruma_core.chain.reader import Block, ChainError, Reverted, Rpc, call_view
from daruma_core.chain.v2 import Pair, pairs_for
from daruma_core.chain.v3 import Pool, read_pool, word_reader
from daruma_core.deploy.inspect import HSKSWAP
from daruma_core.execution.arb import Out, best
from daruma_core.kernel.arb import ArbPlan

KIND = {"v3": 0, "univ2": 1, "solidly": 2}
"""``ArbExecutor.Kind``."""
ZERO = "0x0000000000000000000000000000000000000000"


@dataclass(frozen=True)
class Venue:
    name: str
    kind: int
    pool: str
    factory: str
    buy: Out
    """Quote in, asset out."""
    sell: Out
    """Asset in, quote out."""


FEE_TIERS = (100, 500, 3000, 10_000)
"""HSKSwap's fee tiers: the same two tokens may have a pool at each, and any two of them are two venues. The executor
takes any pool the factory returns for the asset and the quote token (``ArbExecutor._checkVenue``)."""


def _v3_venue(name: str, pool: Pool, asset: str, quote: str, rpc: Rpc) -> Venue:
    more = word_reader(rpc, pool)
    return Venue(name, KIND["v3"], pool.address, ZERO,
                 lambda x: pool.amount_out(x, quote, more), lambda y: pool.amount_out(y, asset, more))  # fmt: skip


def venues_for(rpc: Rpc, chain_id: int, pool: Pool, asset: str, quote: str, block: Block) -> list[Venue]:
    vs = [_v3_venue("HSKSwap", pool, asset, quote, rpc)]
    # the same tokens at HSKSwap's other fee tiers, where a pool exists and holds liquidity
    factory = HSKSWAP.get(chain_id, {}).get("factory")
    for fee in FEE_TIERS if factory else ():
        if fee == pool.fee:
            continue
        (other,) = call_view(rpc, str(factory), "getPool", ("address", "address", "uint24"), ("address",),
                             (asset, quote, fee), block)  # fmt: skip
        if int(str(other), 16) == 0:
            continue
        try:
            tier = read_pool(rpc, str(other), block)
        except (ChainError, Reverted, ValueError):
            continue
        if tier.liquidity > 0:
            vs.append(_v3_venue(f"HSKSwap {fee / 100:g} bps", tier, asset, quote, rpc))
    for p in pairs_for(rpc, chain_id, asset, quote, block):
        if isinstance(p, Pair):
            vs.append(_v2_venue(p, asset, quote))
    return vs


def _v2_venue(p: Pair, asset: str, quote: str) -> Venue:
    def buy(x: int) -> int:
        return p.amount_out(x, quote)

    def sell(y: int) -> int:
        return p.amount_out(y, asset)

    return Venue(p.venue.name, KIND[p.venue.kind], p.pair, p.venue.factory, buy, sell)


def best_plan(
    rpc: Rpc, chain_id: int, vault: str, quote: str, block: Block, *, gas_quote: int, max_in: int
) -> ArbPlan | None:
    """The most profitable arbitrage over every listed asset at ``block``, gross of gas but sized to clear it."""
    plans: list[ArbPlan] = []
    (count,) = call_view(rpc, vault, "poolCount", (), ("uint256",), (), block)
    for i in range(int(count)):
        (pool_addr,) = call_view(rpc, vault, "poolList", ("uint256",), ("address",), (i,), block)
        try:
            pool = read_pool(rpc, str(pool_addr), block)
        except (ChainError, Reverted, ValueError):
            continue
        asset = pool.token1 if pool.token0.lower() == quote.lower() else pool.token0
        vs = venues_for(rpc, chain_id, pool, asset, quote, block)
        by_name = {v.name: v for v in vs}
        plan = best({v.name: (v.buy, v.sell) for v in vs}, gas_quote=gas_quote, max_in=max_in)
        if plan is None:
            continue
        b, s = by_name[plan.buy_venue], by_name[plan.sell_venue]
        plans.append(ArbPlan(asset, b.kind, b.pool, b.factory, s.kind, s.pool, s.factory, plan.amount_in, plan.asset,
                             plan.amount_back, plan.gross))  # fmt: skip
    return max(plans, key=lambda p: p.gross, default=None)
