"""Period roots: ranges of the record committed on HSK Chain through ``DecisionBook.anchor``.

The root of a range is the hash of its last entry. Each entry's hash commits to the one before it, so that one hash
commits to every entry from genesis to the end of the range; a rebuilt or shortened history cannot reproduce a root
that is already on chain. Horos anchored its head in a self-transfer's calldata (``core/commit.py``); Daruma's book
has a function for it, which also refuses on chain any range that does not continue the last one
(``AnchorNotContiguous``), lets only the vault's agent anchor, and emits an ``Anchored`` event an explorer indexes.

``verify_anchors`` is the check a stranger runs: the book's events, and the book's own count and last root, against a
downloaded record. ``verify_binding`` checks the record is the record of the vault and book on the chain it names.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from daruma_core.ledger.chain import Entry

ZERO_ROOT = "0x" + "00" * 32


@dataclass(frozen=True)
class Range:
    """The next range to anchor: ``from_record`` to ``to_record`` inclusive, and its root."""

    from_record: int
    to_record: int
    root: str


@dataclass(frozen=True)
class Anchored:
    """One ``Anchored(index, root, fromRecord, toRecord, prevRoot)`` event, with the transaction that emitted it."""

    index: int
    root: str
    from_record: int
    to_record: int
    prev_root: str
    tx_hash: str
    block_number: int


@dataclass(frozen=True)
class BookState:
    """What the book itself says about its anchors at one block: the evidence an event list must account for."""

    anchor_count: int
    last_root: str
    last_anchored_record: int


class AnchorError(RuntimeError):
    """Anchoring must stop: the local record and the book disagree."""


def verify_anchors(entries: list[Entry], anchored: list[Anchored], book: BookState | None = None) -> tuple[str, ...]:
    """The book's anchors against the record. Problems, or none: contiguous from record 0, each root the record's own
    hash at the range's end, each ``prevRoot`` the root before it, no anchored record missing from the file; and, given
    the book's own state, the events account for every anchor it holds and end at its last root, so an event list read
    from the wrong address or too short a block range cannot pass. Assumes the record itself verified: roots are
    compared with the hashes the entries carry."""
    problems: list[str] = []
    if book is not None:
        if len(anchored) != book.anchor_count:
            problems.append(f"the book holds {book.anchor_count} anchors, {len(anchored)} were read")
        last = anchored[-1].root if anchored else ZERO_ROOT
        if last.lower() != book.last_root.lower():
            problems.append("the last anchor read is not the book's last root")
    expected_from = 0
    prev = ZERO_ROOT
    for i, a in enumerate(anchored):
        if a.index != i:
            problems.append(f"anchor {i}: its index is {a.index}")
        if a.from_record != expected_from:
            problems.append(f"anchor {i}: starts at record {a.from_record}, the last ended at {expected_from - 1}")
        if a.prev_root.lower() != prev.lower():
            problems.append(f"anchor {i}: prevRoot is not the root before it")
        if a.to_record >= len(entries):
            problems.append(
                f"anchor {i}: covers records up to {a.to_record}, the file holds {len(entries)}: it was truncated"
            )
        elif "0x" + entries[a.to_record].hash != a.root.lower():
            problems.append(f"anchor {i}: the root on chain is not the record's hash at entry {a.to_record}")
        expected_from = a.to_record + 1
        prev = a.root
    return tuple(problems)


def next_range(entries: list[Entry], anchored: list[Anchored], book: BookState | None = None) -> Range | None:
    """What to anchor next: from the record after the last anchored one to the newest; None when nothing is new. The
    anchors already on chain are checked against the local record first: a record shorter than what the book holds,
    or one that does not match it, stops anchoring loudly rather than silently."""
    problems = verify_anchors(entries, anchored, book)
    if problems:
        raise AnchorError(f"the local record does not match the book: {problems[0]}")
    start = 0 if not anchored else anchored[-1].to_record + 1
    if start >= len(entries):
        return None
    last = entries[-1]
    return Range(from_record=start, to_record=last.seq, root="0x" + last.hash)


def anchor_terms(r: Range, entries: list[Entry]) -> dict[str, Any]:
    """The agent's call for a range, for the minter, checked once more against the record it roots."""
    if not 0 <= r.from_record <= r.to_record < len(entries) or "0x" + entries[r.to_record].hash != r.root:
        raise AnchorError("the range's root is not the record's hash at its last entry")
    return {"kind": "anchor", "root": r.root, "fromRecord": r.from_record, "toRecord": r.to_record}


def verify_binding(genesis: Entry, chain_id: int, vault: str, vault_book: str) -> tuple[str, ...]:
    """The record is the record of this vault on this chain, and of the book the vault itself names (``BOOK()``)."""
    b = genesis.body
    problems: list[str] = []
    if genesis.kind != "genesis":
        return ("entry 0 is not the genesis entry",)
    if str(b.get("chainId")) != str(chain_id):
        problems.append(f"the record is for chain {b.get('chainId')}, not {chain_id}")
    if str(b.get("vault", "")).lower() != vault.lower():
        problems.append("the record names another vault")
    if str(b.get("book", "")).lower() != vault_book.lower():
        problems.append("the record names a book the vault does not use")
    return tuple(problems)
