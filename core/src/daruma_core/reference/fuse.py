"""The world reference: venue books fused into one price, and that price priced at the size the agent means to trade.

zethos's fusion as an idea (``research/rivals/zethos.md`` sections 10 and 11), made harder to move:

* **Fresh**: a book whose request was sent more than ``max_age_ms`` ago is dropped, by our own clock. A venue time
  more than ``skew_ms`` ahead of the answer is an error in the venue's clock or ours, and drops the book. A venue
  that stamps when it built the answer (Gate, KuCoin, MEXC) and stamps it more than ``max_age_ms`` before we received
  it served a cached book, which is dropped too; HashKey stamps the book's last change, which can be old for a quiet
  book and is not a reason to drop it.
* **Quoted**: a book whose touch is wider than ``max_spread_bps``, or which holds less than ``min_depth_quote`` USDT
  within ``depth_band_bps`` of the median mid, says nothing about the price and cannot count as a source.
* **Agreeing**: a book whose mid is more than ``outlier_bps`` from the median of the quoted mids is dropped; with an
  even number of venues, the two central mids must themselves agree, or the venues are split and the reference is
  down rather than a guess between two camps.
* **Price**: the depth-weighted median of the agreeing mids, with no venue's weight above a third of the
  capped total (``capped_weights``), so no single venue sets the price and two can move it only as far as the
  outlier band allows.
* **Size**: the price for the intended size walks the merged book of the agreeing venues, level by level (ARGUS's
  sweep); a size the books cannot fill has no price, and says so.
* **State**: ``ok`` with at least three agreeing venues, ``degraded`` with two, ``down`` with fewer.

Pure: the same books and the same moment give the same answer, so a snapshot recomputes it (``reference/snapshot.py``).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from enum import StrEnum

from daruma_core.reference.book import Level, OrderBook
from daruma_core.reference.venues import Stamp, VenueBook

BPS = Decimal(10_000)


class State(StrEnum):
    OK = "ok"
    DEGRADED = "degraded"
    DOWN = "down"


@dataclass(frozen=True)
class Rules:
    max_age_ms: int = 10_000
    skew_ms: int = 15_000
    max_spread_bps: int = 100
    min_depth_quote: int = 50
    outlier_bps: int = 50
    depth_band_bps: int = 50
    ok_sources: int = 3
    degraded_sources: int = 2


DEFAULT_RULES = Rules()


@dataclass(frozen=True)
class Source:
    venue: str
    rank: int
    """1 for the venue with the most depth near the price; 0 for a venue not used."""
    mid: str
    spread_bps: str
    depth_quote: str
    weight: str
    used: bool
    why: str


@dataclass(frozen=True)
class Reference:
    state: State
    mid: Decimal | None
    """The capped depth-weighted median of the agreeing mids, USDT per HSK; None when down."""
    size_price: Decimal | None
    """The average price for ``size_quote`` on ``side`` over the merged book; None when it cannot fill or when down."""
    size_quote: Decimal
    side: str
    sources: tuple[Source, ...]
    why: str


def _depth(book: OrderBook, centre: Decimal, band_bps: int) -> Decimal:
    lo = centre * (1 - Decimal(band_bps) / BPS)
    hi = centre * (1 + Decimal(band_bps) / BPS)
    bid = sum((lv.notional for lv in book.bids if lv.price >= lo), Decimal(0))
    ask = sum((lv.notional for lv in book.asks if lv.price <= hi), Decimal(0))
    return bid + ask


def _median(xs: list[Decimal]) -> Decimal:
    s = sorted(xs)
    n = len(s)
    return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2


def _off_bps(x: Decimal, centre: Decimal) -> Decimal:
    return abs(x - centre) / centre * BPS


def capped_weights(weights: list[Decimal]) -> list[Decimal]:
    """Each weight held to at most a third of the capped total: the cap ``c`` solves ``sum(min(w, c)) = 3c`` (water
    filling, largest first), so a venue with any amount of depth counts for no more than a third. With three or fewer
    venues the solution is equal weights."""
    n = len(weights)
    if n == 0:
        return []
    order = sorted(weights, reverse=True)
    for m in range(min(n, 3)):
        rest = sum(order[m:], Decimal(0))
        cap = rest / (3 - m)
        if order[m] <= cap and (m == 0 or order[m - 1] >= cap):
            return [min(w, cap) for w in weights]
    # three or more capped at once: every venue that holds weight counts equally
    return [Decimal(1) for _ in weights]


def weighted_median(points: list[tuple[Decimal, Decimal]]) -> Decimal:
    """The value at which half the capped weight lies on each side (``capped_weights``)."""
    capped = capped_weights([w for _, w in points])
    pairs = sorted(zip((v for v, _ in points), capped, strict=True))
    half = sum(capped, Decimal(0)) / 2
    run = Decimal(0)
    for i, (v, w) in enumerate(pairs):
        run += w
        if run > half:
            return v
        if run == half:
            return (v + pairs[i + 1][0]) / 2
    return pairs[-1][0]


def _walk(levels: list[Level], size_quote: Decimal) -> Decimal | None:
    remaining, spent, qty = size_quote, Decimal(0), Decimal(0)
    for lv in levels:
        if remaining <= 0:
            break
        take = min(remaining, lv.notional)
        qty += take / lv.price
        spent += take
        remaining -= take
    return spent / qty if remaining <= 0 and qty > 0 else None


def _stale(b: VenueBook, now_ms: int, rules: Rules) -> str | None:
    if now_ms - b.sent_ms > rules.max_age_ms:
        return f"stale: requested {now_ms - b.sent_ms} ms ago"
    if b.venue_ms - b.received_ms > rules.skew_ms:
        return f"its clock is {b.venue_ms - b.received_ms} ms ahead of ours"
    if b.stamp is Stamp.GENERATED and b.received_ms - b.venue_ms > rules.max_age_ms + rules.skew_ms:
        return f"a cached book: built {b.received_ms - b.venue_ms} ms before it arrived"
    return None


def fuse(
    books: list[VenueBook], now_ms: int, size_quote: Decimal, side: str, rules: Rules = DEFAULT_RULES
) -> Reference:
    """Fuse venue books into the world reference at ``now_ms`` for a trade of ``size_quote`` USDT on ``side``."""
    if side not in {"BUY", "SELL"}:
        raise ValueError(f"side must be BUY or SELL, not {side!r}")
    if len({b.venue for b in books}) != len(books):
        raise ValueError("the same venue appears twice")
    out: dict[str, Source] = {}

    def drop(b: VenueBook, why: str) -> None:
        out[b.venue] = Source(b.venue, 0, str(b.book.mid), str(b.book.spread_bps.quantize(Decimal("0.1"))), "0", "0",
                              False, why)  # fmt: skip

    fresh: list[VenueBook] = []
    for b in sorted(books, key=lambda x: x.venue):
        why = _stale(b, now_ms, rules)
        if why is not None:
            drop(b, why)
        elif b.book.spread_bps > rules.max_spread_bps:
            drop(b, f"its spread is {b.book.spread_bps:.0f} bps, at most {rules.max_spread_bps}")
        else:
            fresh.append(b)
    quoted: list[tuple[VenueBook, Decimal]] = []
    if fresh:
        centre = _median([b.book.mid for b in fresh])
        for b in fresh:
            depth = _depth(b.book, centre, rules.depth_band_bps)
            if depth < rules.min_depth_quote:
                drop(b, f"only {depth:.2f} USDT within {rules.depth_band_bps} bps of the price")
            else:
                quoted.append((b, depth))
    agreeing: list[tuple[VenueBook, Decimal]] = []
    split = False
    if quoted:
        mids = [b.book.mid for b, _ in quoted]
        median = _median(mids)
        if len(mids) % 2 == 0:
            s = sorted(mids)
            split = _off_bps(s[len(s) // 2], s[len(s) // 2 - 1]) > rules.outlier_bps
        for b, depth in quoted:
            off = _off_bps(b.book.mid, median)
            if off > rules.outlier_bps:
                drop(b, f"outlier: {off:.1f} bps from the median")
            else:
                agreeing.append((b, depth))
    ranked = sorted(agreeing, key=lambda x: (-x[1], x[0].venue))
    capped = dict(zip((b.venue for b, _ in agreeing), capped_weights([d for _, d in agreeing]), strict=True))
    total = sum(capped.values(), Decimal(0))
    for rank, (b, depth) in enumerate(ranked, start=1):
        weight = capped[b.venue] / total if total else Decimal(0)
        out[b.venue] = Source(b.venue, rank, str(b.book.mid), str(b.book.spread_bps.quantize(Decimal("0.1"))),
                              str(depth.quantize(Decimal("0.01"))), str(weight.quantize(Decimal("0.0001"))), True,
                              "agrees")  # fmt: skip
    ordered = tuple(out[k] for k in sorted(out))
    n = len(agreeing)
    if split:
        return Reference(State.DOWN, None, None, size_quote, side, ordered, "the venues are split into two camps")
    state = State.OK if n >= rules.ok_sources else State.DEGRADED if n >= rules.degraded_sources else State.DOWN
    if state is State.DOWN:
        return Reference(state, None, None, size_quote, side, ordered, f"{n} agreeing venue(s): too few to check")
    mid = weighted_median([(b.book.mid, d) for b, d in agreeing])
    levels = [lv for b, _ in agreeing for lv in b.book.side(side)]
    levels.sort(key=lambda lv: lv.price, reverse=side == "SELL")
    price = _walk(levels, size_quote)
    why = f"{n} agreeing venues" + ("" if price is not None else f"; the books cannot fill {size_quote} USDT")
    return Reference(state, mid, price, size_quote, side, ordered, why)
