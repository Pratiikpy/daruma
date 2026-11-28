"""The venues that quote HSK, ETH and BTC against USDT, read with the standard library: one function per venue's
public book.

Probed on 2026-11-28: Gate, KuCoin, MEXC and HashKey Global answer for HSK/USDT, ETH/USDT and BTC/USDT; for HSK, OKX
returns nothing and Bitget does not list it. Each reader returns the book to ``LEVELS`` levels a side (the same depth
the snapshot keeps, so the fused price always recomputes from the record), the venue's timestamp and what it means, the
time the request was sent and the time the answer arrived, and the answer as received. A malformed answer, a malformed
row, or a venue's own error body raises ``VenueError`` with the venue's message: nothing is guessed and nothing is
silently dropped. All venues are read at once, so a slow one cannot age the others.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from enum import StrEnum
from typing import Any, Protocol

from daruma_core.reference.book import DepthError, Level, OrderBook

LEVELS = 50
ASSETS = ("HSK", "ETH", "BTC")
"""The assets with a world price: the base of each listed pool against USDT."""


class VenueError(RuntimeError):
    """A venue that could not be read, or answered something that is not a book."""


class Stamp(StrEnum):
    """What a venue's timestamp means: when it built the answer, or when the book last changed."""

    GENERATED = "generated"
    LAST_CHANGE = "last_change"


@dataclass(frozen=True)
class VenueBook:
    venue: str
    book: OrderBook
    venue_ms: int
    stamp: Stamp
    sent_ms: int
    received_ms: int
    raw: dict[str, Any]


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _get(venue: str, url: str, timeout_s: float) -> dict[str, Any]:
    req = urllib.request.Request(url, headers={"accept": "application/json", "user-agent": "daruma-reference/0.1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as res:  # fixed https venue URLs
            data = json.loads(res.read())
    except urllib.error.HTTPError as error:
        body = error.read()[:300].decode("utf-8", "replace")
        raise VenueError(f"{venue}: HTTP {error.code}: {body}") from error
    except (OSError, ValueError) as error:
        raise VenueError(f"{venue}: {error}") from error
    if not isinstance(data, dict):
        raise VenueError(f"{venue}: the answer is not an object")
    return data


def strict_levels(venue: str, rows: Any, *, descending: bool) -> tuple[Level, ...]:
    """Rows ``[[price, size], ...]`` as levels, sorted, to ``LEVELS``. Any malformed row fails the whole book."""
    if not isinstance(rows, list) or not rows:
        raise VenueError(f"{venue}: no {'bids' if descending else 'asks'} in the answer")
    out: list[Level] = []
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) < 2:
            raise VenueError(f"{venue}: a row is not [price, size]: {row!r}")
        try:
            price, qty = Decimal(str(row[0])), Decimal(str(row[1]))
        except InvalidOperation as error:
            raise VenueError(f"{venue}: a row is not numeric: {row!r}") from error
        if not (price.is_finite() and qty.is_finite()) or price <= 0 or qty <= 0:
            raise VenueError(f"{venue}: a row has a price or size that is not positive: {row!r}")
        out.append(Level(price=price, quantity=qty))
    out.sort(key=lambda lv: lv.price, reverse=descending)
    if len({lv.price for lv in out}) != len(out):
        raise VenueError(f"{venue}: the same price appears twice on one side")
    return tuple(out[:LEVELS])


def make_book(venue: str, bids: Any, asks: Any, venue_ms: Any, stamp: Stamp, raw: dict[str, Any], sent_ms: int,
              received_ms: int, asset: str = "HSK") -> VenueBook:  # fmt: skip
    if not isinstance(venue_ms, int) or isinstance(venue_ms, bool) or venue_ms <= 0:
        raise VenueError(f"{venue}: no timestamp in the answer")
    try:
        book = OrderBook(
            symbol=f"{venue}:{_asset(asset)}/USDT",
            fetched_at=datetime.fromtimestamp(received_ms / 1000, UTC),
            bids=strict_levels(venue, bids, descending=True),
            asks=strict_levels(venue, asks, descending=False),
        )
    except DepthError as error:
        raise VenueError(f"{venue}: {error}") from error
    return VenueBook(venue, book, venue_ms, stamp, sent_ms, received_ms, raw)


def _error_body(venue: str, raw: dict[str, Any], *keys: str) -> None:
    for k in keys:
        if k in raw and raw.get(k) not in (None, "", 0, "0", "200000"):
            raise VenueError(f"{venue}: {raw.get('msg') or raw.get('message') or raw.get(k)}")


def parse_gate(raw: dict[str, Any], sent_ms: int, received_ms: int, asset: str = "HSK") -> VenueBook:
    _error_body("gate", raw, "label")
    return make_book("gate", raw.get("bids"), raw.get("asks"), raw.get("current"), Stamp.GENERATED, raw, sent_ms,
                     received_ms, asset)  # fmt: skip


def parse_kucoin(raw: dict[str, Any], sent_ms: int, received_ms: int, asset: str = "HSK") -> VenueBook:
    if raw.get("code") != "200000" or not isinstance(raw.get("data"), dict):
        raise VenueError(f"kucoin: {raw.get('msg') or 'answered code ' + repr(raw.get('code'))}")
    d = raw["data"]
    return make_book("kucoin", d.get("bids"), d.get("asks"), d.get("time"), Stamp.GENERATED, raw, sent_ms, received_ms,
                     asset)  # fmt: skip


def parse_mexc(raw: dict[str, Any], sent_ms: int, received_ms: int, asset: str = "HSK") -> VenueBook:
    _error_body("mexc", raw, "code")
    return make_book("mexc", raw.get("bids"), raw.get("asks"), raw.get("timestamp"), Stamp.GENERATED, raw, sent_ms,
                     received_ms, asset)  # fmt: skip


def parse_hashkey(raw: dict[str, Any], sent_ms: int, received_ms: int, asset: str = "HSK") -> VenueBook:
    _error_body("hashkey", raw, "code")
    return make_book("hashkey", raw.get("b"), raw.get("a"), raw.get("t"), Stamp.LAST_CHANGE, raw, sent_ms, received_ms,
                     asset)  # fmt: skip


def _asset(asset: str) -> str:
    if asset not in ASSETS:
        raise VenueError(f"no world price is read for {asset!r}; the assets are {', '.join(ASSETS)}")
    return asset


def urls(asset: str = "HSK") -> dict[str, str]:
    """Each venue's public book for ``asset`` against USDT."""
    a = _asset(asset)
    return {
        "gate": f"https://api.gateio.ws/api/v4/spot/order_book?currency_pair={a}_USDT&limit={LEVELS}",
        # KuCoin publishes 20 and 100 levels; the 100 are cut to LEVELS when parsed, like every venue
        "kucoin": f"https://api.kucoin.com/api/v1/market/orderbook/level2_100?symbol={a}-USDT",
        "mexc": f"https://api.mexc.com/api/v3/depth?symbol={a}USDT&limit={LEVELS}",
        "hashkey": f"https://api-glb.hashkey.com/quote/v1/depth?symbol={a}USDT&limit={LEVELS}",
    }


URLS = urls("HSK")


class Parser(Protocol):
    def __call__(self, raw: dict[str, Any], sent_ms: int, received_ms: int, asset: str = "HSK") -> VenueBook: ...


PARSERS: dict[str, Parser] = {
    "gate": parse_gate, "kucoin": parse_kucoin, "mexc": parse_mexc, "hashkey": parse_hashkey,
}  # fmt: skip


def read(venue: str, timeout_s: float = 8.0, asset: str = "HSK") -> VenueBook:
    sent = _now_ms()
    raw = _get(venue, urls(asset)[venue], timeout_s)
    return PARSERS[venue](raw, sent, _now_ms(), asset)


def read_all(timeout_s: float = 8.0, asset: str = "HSK") -> tuple[list[VenueBook], dict[str, str]]:
    """Every venue at once for ``asset``: the books that came back, and why each other one did not."""
    books: list[VenueBook] = []
    failed: dict[str, str] = {}
    targets = urls(asset)
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        futures = {name: pool.submit(read, name, timeout_s, asset) for name in targets}
        for name, fut in futures.items():
            try:
                books.append(fut.result())
            except VenueError as error:
                failed[name] = str(error)
    return books, failed
