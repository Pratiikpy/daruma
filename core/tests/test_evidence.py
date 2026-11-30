"""The price recorder (E2, PRD Q9): a frame of all three pools and their world prices at one block, written so a crash
tears at most the frame in flight, gaps marked, closed days compacted and read back identically, and every unreadable
line counted rather than dropped."""

from __future__ import annotations

import gzip
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from daruma_core.chain.reader import Rpc
from daruma_core.evidence import frames
from daruma_core.evidence.store import Store, day_of, read_day
from daruma_core.evidence.store import frames as replay
from daruma_core.hashing import content_hash
from fork import anvil

DAY_MS = 86_400_000


def fake(at_ms: int, n: int) -> dict[str, Any]:
    f: dict[str, Any] = {"atMs": at_ms, "chainId": 177, "block": {"number": n, "hash": "0x" + f"{n:064x}"}, "pools": []}
    f["hash"] = content_hash(f)
    return f


@pytest.fixture(scope="module")
def mainnet() -> Iterator[Rpc]:
    proc, rpc = anvil(18_630)
    try:
        yield rpc
    finally:
        proc.terminate()


@pytest.mark.live
@pytest.mark.fork
def test_a_frame_holds_every_pool_and_world_price_at_one_block(mainnet: Rpc) -> None:
    f = frames.build(mainnet, 177)
    assert f["hash"] == content_hash({k: v for k, v in f.items() if k != "hash"})
    assert len(f["pools"]) == 3 and {p["world"] for p in f["pools"]} == {"HSK", "ETH", "BTC"}
    for p in f["pools"]:
        assert "missing" not in p, p
        assert p["liquidity"] > 0 and p["twap"]["300"] is not None and p["twap"]["450"] is not None
        assert p["buy"]["ok"] and p["buy"]["out"] > 0 and p["sell"]["ok"] and p["sell"]["out"] > 0
    assert set(f["references"]) == {"HSK", "ETH", "BTC"}
    for ref in f["references"].values():
        assert "snapshot" in ref, ref
        assert ref["hash"] == content_hash(ref["snapshot"]), "each world price recomputes from what the frame holds"


def test_frames_round_trip_and_a_gap_is_marked_never_filled(tmp_path: Path) -> None:
    s = Store(tmp_path, 177, 60)
    t0 = 1_795_000_000_000
    for i, at in enumerate([t0, t0 + 60_000, t0 + 400_000]):
        s.write(fake(at, i))
    got = list(replay(tmp_path / "177"))
    # the evidence is in its canonical form, integers written as decimal strings, as in the record
    assert [int(r["block"]["number"]) for r in got if "atMs" in r] == [0, 1, 2]
    gaps = [{k: int(x) for k, x in r["gap"].items()} for r in got if "gap" in r]
    assert gaps == [{"fromMs": t0 + 60_000, "toMs": t0 + 400_000}]
    m = s.manifest(day_of(t0))
    assert m["frames"] == 3 and m["gaps"] == 1 and m["unreadable"] == 0 and len(m["sha256"]) == 64


def test_a_torn_last_frame_and_junk_are_counted_and_earlier_frames_still_read(tmp_path: Path) -> None:
    s = Store(tmp_path, 177, 60)
    t0 = 1_795_000_000_000
    s.write(fake(t0, 1))
    s.write(fake(t0 + 60_000, 2))
    path = s.path(day_of(t0))
    with path.open("ab") as f:
        f.write(gzip.compress(b"not json\n"))  # a line that is not a record
        f.write(gzip.compress(b'{"atMs": 1, "hash": "forged"}\n'))  # a frame whose hash is wrong
        f.write(gzip.compress(b'{"atMs": 2}\n')[:15])  # a crash mid-write: a torn member
    r = read_day(path)
    assert [int(x["block"]["number"]) for x in r.records if "atMs" in x] == [1, 2]
    assert r.unreadable == 3


def test_a_closed_day_is_compacted_and_reads_back_the_same(tmp_path: Path) -> None:
    s = Store(tmp_path, 177, 60)
    t0 = 1_795_000_000_000
    for i in range(5):
        s.write(fake(t0 + i * 60_000, i))
    before = read_day(s.path(day_of(t0))).records
    s.write(fake(t0 + DAY_MS, 99))  # the next day's first frame closes the day before
    xz = tmp_path / "177" / f"{day_of(t0)}.jsonl.xz"
    assert xz.exists() and not s.path(day_of(t0)).exists()
    assert read_day(xz).records == before
    days = [int(r["block"]["number"]) for r in replay(tmp_path / "177") if "atMs" in r]
    assert days == [0, 1, 2, 3, 4, 99]
    assert s.manifest(day_of(t0))["file"].endswith(".xz")
