"""Which world price a listed pool follows, read from the chain and never assumed.

A pool has a world price when one of its tokens is a mainnet asset the venues quote (WHSK as HSK, WETH as ETH, WBTC as
BTC) and the other is the vault's quote token, USDT. The pool's token order and both tokens' decimals are read from the
chain at the block in use, and the token's ``symbol`` must agree with the table, so a token that changed or a table
that is wrong is refused rather than priced. Addresses: ``research/hsk/HSK_FACTS.md`` (checked on chain 2026-11-27).
"""

from __future__ import annotations

from dataclasses import dataclass

from eth_abi.exceptions import DecodingError

from daruma_core.chain.reader import Block, ChainError, Reverted, Rpc, call_view
from daruma_core.reference.snapshot import PoolForm

MAINNET_USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029"
WORLD_ASSETS: dict[str, tuple[str, str]] = {
    "0xb210d2120d57b758ee163cffb43e73728c471cf1": ("HSK", "WHSK"),
    "0xefd4bc9afd210517803f293ababd701caeecdfd0": ("ETH", "WETH"),
    "0x6119ca49a79f5825c8b345f8d7ac36b272565b14": ("BTC", "WBTC"),
}
"""Mainnet token address (lower case) to the venues' asset name and the token's own symbol."""


@dataclass(frozen=True)
class WorldPool:
    """The world asset a pool follows and how the pool writes its price, or why it has none."""

    asset: str | None
    form: PoolForm | None
    why: str


def _addr(rpc: Rpc, to: str, fn: str, block: Block) -> str:
    (a,) = call_view(rpc, to, fn, (), ("address",), (), block)
    return str(a).lower()


def world_pool(rpc: Rpc, pool: str, asset: str, quote: str, block: Block) -> WorldPool:
    """The world price ``pool`` follows for the vault's ``asset`` against the vault's ``quote``."""
    a, q = asset.lower(), quote.lower()
    try:
        t0, t1 = _addr(rpc, pool, "token0", block), _addr(rpc, pool, "token1", block)
        if {t0, t1} != {a, q}:
            return WorldPool(None, None, f"the pool's tokens are {t0} and {t1}, not the vault's asset and quote")
        if q != MAINNET_USDT:
            return WorldPool(None, None, f"the quote token {q} is not mainnet USDT; no world price is read for it")
        known = WORLD_ASSETS.get(a)
        if known is None:
            return WorldPool(None, None, f"no venue quotes the token {a}")
        name, symbol = known
        (sym,) = call_view(rpc, a, "symbol", (), ("string",), (), block)
        if sym != symbol:
            return WorldPool(None, None, f"the token {a} calls itself {sym!r}, not {symbol!r}")
        (da,) = call_view(rpc, a, "decimals", (), ("uint8",), (), block)
        (dq,) = call_view(rpc, q, "decimals", (), ("uint8",), (), block)
    except (ChainError, Reverted, DecodingError) as error:
        return WorldPool(None, None, f"the pool's tokens could not be read: {error}")
    form = PoolForm(asset_is_token0=a == t0, asset_decimals=int(da), quote_decimals=int(dq))
    return WorldPool(name, form, f"{symbol}/USDT follows {name}/USDT")
