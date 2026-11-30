"""Period roots on a fork of HSK Chain mainnet with the real decision book: the agent anchors ranges of a real record,
the events are read back and verified against the file, an altered file fails against them, and a range that skips a
record is refused by the book itself."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from eth_hash.auto import keccak

from daruma_core.chain.reader import read_anchors, read_book_state, read_vault
from daruma_core.ledger.anchors import anchor_terms, next_range, verify_anchors, verify_binding
from daruma_core.ledger.chain import Ledger, Signer, entry_hash, verify
from daruma_core.ledger.recorder import Recorder
from fork import ACCOUNTS, POOL, Fork, ForkError, calldata, start

KEY = bytes(range(32))


@pytest.fixture(scope="module")
def fork() -> Iterator[Fork]:
    f = start(18_611)
    try:
        yield f
    finally:
        f.stop()


def _send_anchor(fork: Fork, terms: dict[str, object]) -> None:
    fork.send(
        "agent",
        fork.book,
        calldata(
            "anchor",
            ("bytes32", "uint64", "uint64"),
            (bytes.fromhex(str(terms["root"])[2:]), terms["fromRecord"], terms["toRecord"]),
        ),
    )


@pytest.mark.fork
def test_ranges_of_the_record_are_anchored_read_back_and_verified(fork: Fork, tmp_path: Path) -> None:
    deployed, _ = fork.head()
    lg = Ledger(tmp_path / "record", Signer(KEY))
    lg.genesis(chain_id=177, vault=fork.vault, book=fork.book, policy_hash="ab" * 32)
    rec = Recorder(lg)
    for i in range(3):
        lg.append("ruling", {"approvedAmountIn": i, "refused": i == 0})

    for batch in range(2):
        head, _ = fork.head()
        anchored = read_anchors(fork.rpc, fork.book, deployed - 50, head)
        r = next_range(list(lg), anchored)
        assert r is not None
        _send_anchor(fork, anchor_terms(r, list(lg)))
        head, _ = fork.head()
        anchored = read_anchors(fork.rpc, fork.book, deployed - 50, head)
        assert anchored[-1].root == r.root and anchored[-1].to_record == r.to_record
        rec.anchor(anchored[-1])  # recorded after the chain shows it
        for i in range(2):
            lg.append("ruling", {"approvedAmountIn": 10 + batch * 2 + i, "refused": False})

    head, _ = fork.head()
    anchored = read_anchors(fork.rpc, fork.book, deployed - 50, head)
    entries = list(lg)
    assert len(anchored) == 2 and anchored[1].from_record == anchored[0].to_record + 1
    assert verify(entries, Signer(KEY).public_key).ok
    book = read_book_state(fork.rpc, fork.book, head)
    assert verify_anchors(entries, anchored, book) == ()
    # events read from too short a range: the book's own count catches it
    assert any("book holds 2" in p for p in verify_anchors(entries, anchored[:1], book))
    _, _cfg, vault_book, _ = read_vault(fork.rpc, fork.vault, POOL, 177, head)
    assert verify_binding(entries[0], 177, fork.vault, vault_book) == ()
    assert verify_binding(entries[0], 133, fork.vault, vault_book)

    # the command line, given the chain: the record is checked against the book's anchors and called the agent's
    from daruma_core.ledger.__main__ import main

    assert main(["verify", str(tmp_path / "record"), "--rpc", fork.rpc.url, "--vault", fork.vault,
                 "--from-block", str(deployed - 50)]) == 0  # fmt: skip

    # the key holder rewrites an anchored ruling and rebuilds the chain: it verifies on its own, not against the book
    rows = [dict(e.__dict__) for e in entries]
    rows[2]["body"] = {"approvedAmountIn": "7", "refused": "False"}
    prev = rows[1]["hash"]
    for row in rows[2:]:
        row["prev"] = prev
        row["hash"] = entry_hash(row["seq"], row["kind"], row["at"], row["body"], prev)
        prev = row["hash"]
    from daruma_core.ledger.chain import Entry

    forged = [Entry(**{**row, "sig": Signer(KEY).sign(row["hash"]), "raw": ""}) for row in rows]
    assert verify(forged, Signer(KEY).public_key).ok
    problems = verify_anchors(forged, anchored)
    assert problems and all("not the record's hash" in p for p in problems)
    lg.close()


@pytest.mark.fork
def test_a_range_that_skips_a_record_is_refused_by_the_book(fork: Fork) -> None:
    head, _ = fork.head()
    expected = int.from_bytes(fork.rpc.call(fork.book, keccak(b"lastAnchoredRecord()")[:4], head), "big") + 1
    not_contiguous = "0x" + keccak(b"AnchorNotContiguous(uint64)").hex()[:8]
    with pytest.raises(ForkError, match=f"reverted: {not_contiguous}"):
        _send_anchor(fork, {"root": "0x" + "ab" * 32, "fromRecord": expected + 1, "toRecord": expected + 3})
    with pytest.raises(ForkError):
        fork.send(ACCOUNTS["stranger"], fork.book,
                  calldata("anchor", ("bytes32", "uint64", "uint64"), (b"\x01" * 32, expected, expected)))  # fmt: skip
