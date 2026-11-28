"""A reference snapshot: everything the fused price was computed from, and the result it gave, canonical and hashed, so
a visitor recomputes the price from the record alone and checks it is the one that was used (PRD W2').

The snapshot keeps each venue's answer exactly as received with its request and arrival times, the venues that
failed and why, the APRO slow check, the rules, the size and side, and the result: state, mid, size price and the tick
it becomes for the pool. ``recompute`` parses the recorded answers with the same parsers the live read used and runs
the same fusion; ``check`` says whether that reproduces the recorded result.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from eth_abi.exceptions import DecodingError

from daruma_core.chain.reader import Block, ChainError, Reverted, Rpc, call_view
from daruma_core.hashing import content_hash
from daruma_core.reference.fuse import BPS, DEFAULT_RULES, Reference, Rules, fuse
from daruma_core.reference.ticks import tick_for_price
from daruma_core.reference.venues import PARSERS, VenueBook, VenueError

APRO_HSK_USD = "0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b"
"""APRO's HSK/USD push feed on mainnet (``description()`` reads "HSK/USD"; checked 2026-11-28). It answers off-chain
calls only, so it is a slow check beside the venues, never a source of the price."""
APRO_MAX_AGE_S = 86_400
"""The feed updates about every 13 hours (research/hsk/HSK_FACTS.md); a day without an update says nothing."""
APRO_BAND_BPS = 300
_TIMES = frozenset({"current", "update", "time", "timestamp", "t", "lastUpdateId", "sequence"})


@dataclass(frozen=True)
class Apro:
    price: Decimal | None
    updated_at: int
    agrees: bool | None
    """None when it could not be read or is too old to say anything."""
    why: str


def read_apro(rpc: Rpc, block: Block, now_s: int, fused_mid: Decimal | None) -> Apro:
    """APRO's latest HSK/USD round as a check on the fused mid (USD and USDT taken as equal within the band)."""
    try:
        (decimals,) = call_view(rpc, APRO_HSK_USD, "decimals", (), ("uint8",), (), block)
        _, answer, _, updated, _ = call_view(
            rpc, APRO_HSK_USD, "latestRoundData", (), ("uint80", "int256", "uint256", "uint256", "uint80"), (), block
        )
    except (ChainError, Reverted, DecodingError) as error:
        return Apro(None, 0, None, f"APRO could not be read: {error}")
    if int(answer) <= 0:
        return Apro(None, int(updated), None, f"APRO answered {answer}, which is not a price")
    if int(updated) > now_s + 300:
        return Apro(None, int(updated), None, "APRO's round is stamped in the future")
    price = Decimal(int(answer)) / Decimal(10) ** int(decimals)
    age = now_s - int(updated)
    if age > APRO_MAX_AGE_S:
        return Apro(price, int(updated), None, f"APRO is {age} s old")
    if fused_mid is None:
        return Apro(price, int(updated), None, "no fused price to check")
    off = abs(price - fused_mid) / fused_mid * BPS
    return Apro(price, int(updated), off <= APRO_BAND_BPS, f"APRO is {off:.0f} bps from the venues, {age} s old")


@dataclass(frozen=True)
class PoolForm:
    """How the pool writes the price: token order and decimals."""

    asset_is_token0: bool
    asset_decimals: int
    quote_decimals: int


WHSK_USDT = PoolForm(asset_is_token0=True, asset_decimals=18, quote_decimals=6)
"""HSKSwap's mainnet WHSK/USDT pool: WHSK is token0 (checked on chain 2026-11-28)."""


def result_of(ref: Reference, form: PoolForm) -> dict[str, Any]:
    tick = None
    if ref.mid is not None:
        tick = tick_for_price(ref.mid, asset_is_token0=form.asset_is_token0, asset_decimals=form.asset_decimals,
                              quote_decimals=form.quote_decimals)  # fmt: skip
    return {
        "state": ref.state.value,
        "mid": None if ref.mid is None else str(ref.mid),
        "sizePrice": None if ref.size_price is None else str(ref.size_price),
        "tick": tick,
        "why": ref.why,
        "sources": ref.sources,
    }


def take(
    books: list[VenueBook],
    failed: dict[str, str],
    apro: Apro | None,
    now_ms: int,
    size_quote: Decimal,
    side: str,
    form: PoolForm = WHSK_USDT,
    rules: Rules = DEFAULT_RULES,
) -> tuple[dict[str, Any], Reference, str]:
    """The snapshot, the reference fused from the live books, and the snapshot's hash. The result is computed from the
    books as read and recorded beside them; ``check`` proves the record reproduces it."""
    ref = fuse(books, now_ms, size_quote, side, rules)
    apro_part = None
    if apro is not None:
        apro_part = {"price": None if apro.price is None else str(apro.price), "updatedAt": apro.updated_at,
                     "agrees": apro.agrees, "why": apro.why}  # fmt: skip
    snap: dict[str, Any] = {
        "atMs": now_ms,
        "sizeQuote": str(size_quote),
        "side": side,
        "rules": rules,
        "pool": form,
        "venues": [
            {"venue": b.venue, "sentMs": b.sent_ms, "receivedMs": b.received_ms, "answer": b.raw}
            for b in sorted(books, key=lambda x: x.venue)
        ],
        "failed": dict(sorted(failed.items())),
        "apro": apro_part,
        "result": result_of(ref, form),
    }
    return snap, ref, content_hash(snap)


def recompute(snap: dict[str, Any]) -> Reference:
    """The fused reference from a snapshot alone: the recorded answers, parsed again, fused again."""
    books: list[VenueBook] = []
    seen: set[str] = set()
    for v in snap["venues"]:
        name = str(v["venue"])
        if name in seen or name not in PARSERS:
            raise VenueError(f"the snapshot holds venue {name!r} twice or a venue with no parser")
        seen.add(name)
        books.append(PARSERS[name](_ints(v["answer"]), int(v["sentMs"]), int(v["receivedMs"])))
    r = snap["rules"]
    rules = r if isinstance(r, Rules) else Rules(**{k: int(x) for k, x in r.items()})
    return fuse(books, int(snap["atMs"]), Decimal(snap["sizeQuote"]), str(snap["side"]), rules)


def _form(p: Any) -> PoolForm:
    if isinstance(p, PoolForm):
        return p
    a0 = p["asset_is_token0"]
    return PoolForm(a0 is True or a0 == "True", int(p["asset_decimals"]), int(p["quote_decimals"]))


def check(snap: dict[str, Any]) -> bool:
    """Whether the snapshot's recorded result is what its recorded answers give."""
    again = result_of(recompute(snap), _form(snap["pool"]))
    return content_hash(again) == content_hash(snap["result"])


def _ints(raw: Any) -> Any:
    """A recorded answer read back from the ledger, where integers are decimal strings, in the venue's own types: the
    timestamps the parsers require as integers come back as integers."""
    if isinstance(raw, dict):
        return {k: int(v) if k in _TIMES and isinstance(v, str) and v.isdigit() else _ints(v) for k, v in raw.items()}
    if isinstance(raw, list):
        return [_ints(x) for x in raw]
    return raw
