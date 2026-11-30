"""The world reference. Books are built as each venue answers (the real parsers read them), and every finding of the B11
review is a test: venues with no depth near the price do not count, no venue's weight passes a third, two camps make
the reference down, clock skew and cached answers are dropped, error bodies name the venue's message, the snapshot
records its result and the record reproduces it, and the tick never states a price above the venues'."""

from __future__ import annotations

import time
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from daruma_core.chain.reader import Rpc
from daruma_core.reference import venues
from daruma_core.reference.fuse import Rules, State, capped_weights, fuse, weighted_median
from daruma_core.reference.snapshot import check, read_apro, recompute, take
from daruma_core.reference.ticks import price_for_tick, tick_for_price
from daruma_core.reference.venues import VenueBook, VenueError

NOW = 1_795_863_500_000
D = Decimal


def rows(mid: Decimal, spread_bps: int, qty: str, levels: int, bid: bool) -> list[list[str]]:
    half = mid * D(spread_bps) / D(20_000)
    step = mid * D("0.001")
    sign = -1 if bid else 1
    return [[str(mid + sign * (half + step * i)), qty] for i in range(levels)]


def answer(venue: str, mid: str, *, spread_bps: int = 20, qty: str = "5000", levels: int = 5,
           venue_ms: int = NOW - 400) -> dict[str, Any]:  # fmt: skip
    m = D(mid)
    b, a = rows(m, spread_bps, qty, levels, True), rows(m, spread_bps, qty, levels, False)
    if venue == "gate":
        return {"current": venue_ms, "update": venue_ms, "bids": b, "asks": a}
    if venue == "kucoin":
        return {"code": "200000", "data": {"time": venue_ms, "sequence": "1", "bids": b, "asks": a}}
    if venue == "mexc":
        return {"lastUpdateId": 1, "bids": b, "asks": a, "timestamp": venue_ms}
    return {"t": venue_ms, "b": b, "a": a}


def vb(venue: str, mid: str, *, age_ms: int = 500, **kw: Any) -> VenueBook:
    return venues.PARSERS[venue](answer(venue, mid, **kw), NOW - age_ms, NOW - age_ms + 100)


FOUR = [vb("gate", "0.0804"), vb("kucoin", "0.0805"), vb("hashkey", "0.0803"), vb("mexc", "0.0802")]


def test_agreeing_venues_are_ok_ranked_by_depth_and_weighted_at_most_a_third() -> None:
    r = fuse(FOUR, NOW, D(20), "BUY")
    assert r.state is State.OK and r.mid is not None
    used = [s for s in r.sources if s.used]
    assert sorted(s.rank for s in used) == [1, 2, 3, 4]
    assert all(D(s.weight) <= D(1) / 3 + D("0.0001") for s in used)


def test_review_1_a_venue_with_no_depth_near_the_price_cannot_count() -> None:
    thin = [vb("gate", "0.0800", qty="50000"), vb("kucoin", "0.0800", spread_bps=278, qty="1"),
            vb("hashkey", "0.0800", spread_bps=90, qty="0.001")]  # fmt: skip
    r = fuse(thin, NOW, D(20), "BUY")
    assert r.state is State.DOWN, "one deep venue alone cannot be checked against anything"
    whys = {s.venue: s.why for s in r.sources}
    assert "spread" in whys["kucoin"] and "USDT within" in whys["hashkey"]


def test_review_2_one_heavy_venue_cannot_set_the_price() -> None:
    honest = [vb("gate", "0.0800"), vb("kucoin", "0.0800"), vb("hashkey", "0.0800")]
    heavy = vb("mexc", str(D("0.0800") * D("1.0049")), qty="10000000")
    r = fuse([*honest, heavy], NOW, D(20), "BUY")
    assert r.state is State.OK and r.mid is not None
    assert abs(r.mid - D("0.0800")) / D("0.0800") * 10_000 < 1, "the median of capped weights stays with the three"


def test_review_2_two_camps_make_the_reference_down() -> None:
    camps = [vb("gate", "0.0800"), vb("kucoin", "0.0800"), vb("hashkey", "0.0808"), vb("mexc", "0.0808")]
    r = fuse(camps, NOW, D(20), "BUY")
    assert r.state is State.DOWN and r.mid is None and "split" in r.why


def test_review_4_clock_skew_cached_answers_and_quiet_books() -> None:
    ahead = vb("gate", "0.0804", venue_ms=NOW + 60_000)
    cached = vb("kucoin", "0.0804", venue_ms=NOW - 60_000)
    quiet = vb("hashkey", "0.0804", venue_ms=NOW - 600_000)  # HashKey stamps the last change: an old one is fine
    r = fuse([ahead, cached, quiet, vb("mexc", "0.0804")], NOW, D(20), "BUY")
    whys = {s.venue: s.why for s in r.sources}
    assert "ahead of ours" in whys["gate"] and "cached" in whys["kucoin"] and whys["hashkey"] == "agrees"
    assert fuse([vb("gate", "0.0804", age_ms=60_000)], NOW, D(20), "BUY").sources[0].why.startswith("stale")


def test_too_few_venues_and_a_size_the_books_cannot_fill() -> None:
    assert fuse(FOUR[:2], NOW, D(20), "BUY").state is State.DEGRADED
    assert fuse(FOUR[:1], NOW, D(20), "BUY").state is State.DOWN
    small, large = fuse(FOUR, NOW, D(20), "BUY"), fuse(FOUR, NOW, D(1_500), "BUY")
    assert small.size_price is not None and large.size_price is not None and large.size_price > small.size_price
    s_small, s_large = fuse(FOUR, NOW, D(20), "SELL"), fuse(FOUR, NOW, D(1_500), "SELL")
    assert s_small.size_price is not None and s_large.size_price is not None and s_large.size_price < s_small.size_price
    huge = fuse(FOUR, NOW, D(10_000_000), "BUY")
    assert huge.size_price is None and "cannot fill" in huge.why
    with pytest.raises(ValueError):
        fuse([*FOUR, FOUR[0]], NOW, D(20), "BUY")
    with pytest.raises(ValueError):
        fuse(FOUR, NOW, D(20), "HOLD")


def test_weighted_median_caps_each_weight_at_a_third_of_the_capped_total() -> None:
    assert weighted_median([(D(1), D(1)), (D(2), D(1)), (D(3), D(1000))]) == D(2)
    assert weighted_median([(D(1), D(1)), (D(3), D(1))]) == D(2)
    for ws in ([D(1), D(1), D(1), D(1000)], [D(5), D(3), D(2), D(1)], [D(1), D(1)], [D(9), D(1), D(1), D(1), D(1)]):
        c = capped_weights(ws)
        assert max(c) <= sum(c, D(0)) / D(3) + D("1e-20") or len(ws) < 3
        assert all(x <= w for x, w in zip(c, ws, strict=True)) or len(ws) < 3


@settings(max_examples=400, deadline=None)
@given(st.lists(st.tuples(st.decimals(min_value=D("0.0790"), max_value=D("0.0820"), places=5),
                          st.integers(5, 400), st.sampled_from(["0.01", "5", "500", "5000000"])),
                min_size=1, max_size=4))  # fmt: skip
def test_any_books_the_price_lies_within_the_agreeing_and_each_is_quoted_and_within_the_band(
    spec: list[tuple[Decimal, int, str]],
) -> None:
    names = ["gate", "kucoin", "mexc", "hashkey"]
    books = [vb(names[i], str(m), spread_bps=s, qty=q) for i, (m, s, q) in enumerate(spec)]
    r = fuse(books, NOW, D(20), "BUY")
    used = [s for s in r.sources if s.used]
    rules = Rules()
    for s in used:
        assert D(s.spread_bps) <= rules.max_spread_bps and D(s.depth_quote) >= rules.min_depth_quote
        limit = max(D(1) / D(3), D(1) / D(len(used)))
        assert D(s.weight) <= limit + D("0.0001")
    if r.mid is not None:
        assert min(D(s.mid) for s in used) <= r.mid <= max(D(s.mid) for s in used)
        assert len(used) >= rules.degraded_sources


@pytest.mark.parametrize(
    ("venue", "body", "message"),
    [
        ("gate", {"label": "INVALID_CURRENCY_PAIR", "message": "Invalid currency pair HSK_USDT"}, "Invalid currency"),
        ("kucoin", {"code": "400100", "msg": "This pair is not provided at present"}, "not provided"),
        ("mexc", {"code": -1121, "msg": "Invalid symbol."}, "Invalid symbol"),
        ("hashkey", {"code": -100011, "msg": "Invalid Symbol"}, "Invalid Symbol"),
    ],
)
def test_review_7_a_venues_error_body_names_its_own_message(venue: str, body: dict[str, Any], message: str) -> None:
    with pytest.raises(VenueError, match=message):
        venues.PARSERS[venue](body, NOW, NOW)


def test_review_7_a_malformed_row_fails_the_book_and_depth_is_cut_to_the_shared_level() -> None:
    bad = answer("gate", "0.0804")
    bad["asks"][2] = ["0.081", "-3"]
    with pytest.raises(VenueError, match="not positive"):
        venues.parse_gate(bad, NOW, NOW)
    deep = answer("kucoin", "0.0804", levels=100)
    assert len(venues.parse_kucoin(deep, NOW, NOW).book.asks) == venues.LEVELS


def test_review_3_the_snapshot_records_its_result_and_the_record_reproduces_it(tmp_path: Path) -> None:
    deep = [vb("gate", "0.0804", levels=100), vb("kucoin", "0.0805", levels=100), vb("hashkey", "0.0803")]
    snap, ref, h = take(deep, {"okx": "no answer"}, None, NOW, D(2_000), "BUY")
    assert ref == fuse(deep, NOW, D(2_000), "BUY"), "what is recorded is what the live books gave"
    assert check(snap) and recompute(snap) == ref
    assert ref.mid is not None
    assert snap["result"]["tick"] == tick_for_price(ref.mid, asset_is_token0=True, asset_decimals=18, quote_decimals=6)
    from daruma_core.ledger.chain import Ledger, Signer
    from daruma_core.ledger.recorder import Recorder

    lg = Ledger(tmp_path / "r", Signer(bytes(range(32))))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    e = Recorder(lg).reference(snap, h)
    assert e.kind == "reference"
    stored = lg.body_of(e.seq)["reference"]
    assert check(stored), "the ledger's copy, integers as strings, reproduces the recorded result"
    forged = {**stored, "result": {**stored["result"], "mid": "0.09"}}
    assert not check(forged)
    lg.close()


@pytest.mark.parametrize("price", ["0.0804", "0.07993", "1", "0.000001", "65000"])
def test_review_6_the_tick_never_states_a_price_above_the_venues(price: str) -> None:
    p = D(price)
    for a0 in (True, False):
        t = tick_for_price(p, asset_is_token0=a0, asset_decimals=18, quote_decimals=6)
        at = price_for_tick(t, asset_is_token0=a0, asset_decimals=18, quote_decimals=6)
        higher = price_for_tick(t + (1 if a0 else -1), asset_is_token0=a0, asset_decimals=18, quote_decimals=6)
        assert at <= p < higher, f"{price} asset-is-token0={a0}: {at} <= {p} < {higher}"
    for out_of_range in ("1e-60", "1e-400", "1e60"):
        with pytest.raises(ValueError):
            tick_for_price(D(out_of_range), asset_is_token0=True, asset_decimals=18, quote_decimals=6)


@pytest.mark.live
def test_review_5_apro_is_read_as_a_check_with_its_own_decimals() -> None:
    now = int(time.time())
    a = read_apro(Rpc("https://mainnet.hsk.xyz"), "latest", now, D("0.0804"))
    assert a.price is not None and D("0.001") < a.price < D("10"), a.why
    assert a.agrees is not None or "old" in a.why
    bad = read_apro(Rpc("http://127.0.0.1:9", timeout_s=2), "latest", now, D("0.0804"))
    assert bad.price is None and "could not be read" in bad.why


@pytest.mark.live
def test_the_four_live_venues_answer_and_fuse_near_apro() -> None:
    books, failed = venues.read_all()
    assert len(books) >= 3, f"venues that failed: {failed}"
    now = time.time_ns() // 1_000_000
    r = fuse(books, now, D(20), "BUY")
    assert r.state in {State.OK, State.DEGRADED}, r.why
    a = read_apro(Rpc("https://mainnet.hsk.xyz"), "latest", now // 1000, r.mid)
    assert a.agrees is not False, f"the venues and APRO disagree: {a.why}"
