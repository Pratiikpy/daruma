"""ARGUS's order-book tests (``tests/test_depth.py``), copied with the parts of the module they test; the tests of
the Bitget fetchers and the cost model stay behind with them."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest

from daruma_core.reference.book import DepthError, Level, OrderBook

NOW = datetime(2026, 9, 14, tzinfo=UTC)


def _book(
    bids: list[tuple[str, str]] | None = None,
    asks: list[tuple[str, str]] | None = None,
) -> OrderBook:
    """A book whose levels are round numbers, so every expected answer is checkable by hand."""
    return OrderBook(
        symbol="TESTUSDT",
        fetched_at=NOW,
        bids=tuple(
            Level(price=Decimal(p), quantity=Decimal(q))
            for p, q in (bids or [("99", "10"), ("98", "10"), ("97", "100")])
        ),
        asks=tuple(
            Level(price=Decimal(p), quantity=Decimal(q))
            for p, q in (asks or [("101", "10"), ("102", "10"), ("103", "100")])
        ),
    )


class TestTheQuoteIsNotTheCost:
    def test_a_size_inside_the_touch_pays_the_half_spread(self) -> None:
        """$101 buys one unit at 101 against a mid of 100: exactly 100bps, which is half of the
        200bps quoted spread. The quote is a round trip; one side pays half of it."""
        sweep = _book().sweep(Decimal("101"), direction="BUY")
        assert sweep.levels_consumed == 1
        assert sweep.slippage_bps == pytest.approx(Decimal("100"), abs=Decimal("0.01"))
        assert sweep.complete

    def test_a_size_that_walks_two_levels_pays_more_than_the_quote(self) -> None:
        book = _book()
        small = book.sweep(Decimal("101"), direction="BUY").slippage_bps
        large = book.sweep(Decimal("2000"), direction="BUY").slippage_bps
        # The smallest possible taker trade pays exactly half the quoted spread; anything that
        # walks a second level pays strictly more than that floor.
        assert small == pytest.approx(book.spread_bps / 2, abs=Decimal("0.01"))
        assert large > small
        assert book.sweep(Decimal("2000"), direction="BUY").levels_consumed == 2

    def test_the_quoted_spread_is_the_touch(self) -> None:
        assert _book().spread_bps == pytest.approx(Decimal("200"), abs=Decimal("0.01"))
        assert _book().mid == Decimal("100")

    def test_selling_walks_the_bids_not_the_asks(self) -> None:
        """Getting the side backwards prices the trade you did not do, and returns a number."""
        book = _book(asks=[("101", "1"), ("200", "1000")])
        buy = book.sweep(Decimal("5000"), direction="BUY")
        sell = book.sweep(Decimal("5000"), direction="SELL")
        assert buy.slippage_bps > sell.slippage_bps
        assert book.side("SELL")[0].price == Decimal("99")

    def test_both_directions_report_a_positive_cost(self) -> None:
        book = _book()
        assert book.sweep(Decimal("500"), direction="BUY").slippage_bps > 0
        assert book.sweep(Decimal("500"), direction="SELL").slippage_bps > 0


class TestPartialFillsAreNotHiddenCheapFills:
    def test_a_size_the_book_cannot_absorb_is_marked_incomplete(self) -> None:
        book = _book(asks=[("101", "1"), ("102", "1")])
        sweep = book.sweep(Decimal("1000000"), direction="BUY")
        assert not sweep.complete
        assert sweep.filled_notional < Decimal("1000000")


class TestTheInverseQuestion:
    def test_executable_within_stops_at_the_budget(self) -> None:
        """A symmetric book, so the mid is exactly 100 and the arithmetic is checkable: the first
        ask sits 10bps above it and the second a thousand bps above, so a 50bps budget buys all of
        level one and none of level two."""
        book = _book(bids=[("99.9", "10")], asks=[("100.1", "10"), ("110", "1000")])
        assert book.mid == Decimal("100")
        allowed = book.executable_within(Decimal("50"), direction="BUY")
        assert allowed == pytest.approx(Decimal("1001"), abs=Decimal("1"))

    def test_a_bigger_budget_carries_more_size(self) -> None:
        book = _book()
        assert book.executable_within(Decimal("400")) >= book.executable_within(Decimal("120"))

    def test_a_zero_budget_is_refused(self) -> None:
        with pytest.raises(DepthError, match="budget must be positive"):
            _book().executable_within(Decimal("0"))


class TestItRefusesBadBooks:
    def test_a_crossed_book_is_a_feed_error_not_an_arbitrage(self) -> None:
        with pytest.raises(DepthError, match="crossed"):
            OrderBook(
                symbol="X",
                fetched_at=NOW,
                bids=(Level(price=Decimal("101"), quantity=Decimal("1")),),
                asks=(Level(price=Decimal("100"), quantity=Decimal("1")),),
            )

    def test_a_one_sided_book_cannot_be_priced(self) -> None:
        with pytest.raises(DepthError, match="one-sided"):
            OrderBook(
                symbol="X",
                fetched_at=NOW,
                bids=(Level(price=Decimal("99"), quantity=Decimal("1")),),
                asks=(),
            )

    def test_a_zero_notional_sweep_is_refused(self) -> None:
        with pytest.raises(DepthError, match="positive notional"):
            _book().sweep(Decimal("0"))

    def test_an_unknown_side_is_refused(self) -> None:
        with pytest.raises(DepthError, match="BUY or SELL"):
            _book().side("HOLD")


class TestImbalance:
    def test_a_balanced_book_is_a_half(self) -> None:
        book = _book(bids=[("99", "10")], asks=[("101", "10")])
        assert book.imbalance() == pytest.approx(Decimal("0.5"), abs=Decimal("0.01"))

    def test_a_bid_heavy_book_reads_above_a_half(self) -> None:
        book = _book(bids=[("99", "100")], asks=[("101", "1")])
        assert book.imbalance() > Decimal("0.9")
