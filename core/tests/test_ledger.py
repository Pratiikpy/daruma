"""The record: Horos's ledger tests, ported (each tamper is an attack, and each must be caught), and the defects the
harvest notes named, each as a test: the day rollover, the rescan per append, a torn last line, a second writer."""

from __future__ import annotations

import dataclasses
import itertools
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from daruma_core.ledger.anchors import Anchored, AnchorError, anchor_terms, next_range, verify_anchors
from daruma_core.ledger.chain import (
    GENESIS_PREV,
    Entry,
    Ledger,
    LedgerError,
    Signer,
    entry_hash,
    verify,
    verify_directory,
)

KEY = bytes(range(32))


def clock(times: list[str]) -> Callable[[], str]:
    it: Iterator[str] = iter(times)
    last = {"t": "2026-11-28T00:00:00Z"}

    def now() -> str:
        last["t"] = next(it, last["t"])
        return last["t"]

    return now


@pytest.fixture
def ledger(tmp_path: Path) -> Iterator[Ledger]:
    lg = Ledger(tmp_path / "record", Signer(KEY))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    yield lg
    lg.close()


def _rows(lg: Ledger) -> list[dict[str, Any]]:
    return [json.loads(e.line()) for e in lg]


def _rewrite(lg: Ledger, rows: list[dict[str, Any]]) -> list[Entry]:
    """What a forger does to the file: write rows back, by day."""
    for f in lg.files():
        f.unlink()
    for r in rows:
        with (lg.dir / f"{r['at'][:10]}.jsonl").open("a", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(r, separators=(",", ":"), ensure_ascii=False) + "\n")
    return list(lg)


def _rehash(r: dict[str, Any]) -> None:
    r["hash"] = entry_hash(int(r["seq"]), r["kind"], r["at"], r["body"], r["prev"])


def _ruling(lg: Ledger, approved: int) -> Entry:
    return lg.append("ruling", {"approvedAmountIn": approved, "refused": approved == 0})


def test_an_empty_ledger_has_the_genesis_prev_and_entry_zero_is_the_key(tmp_path: Path) -> None:
    lg = Ledger(tmp_path / "r", Signer(KEY))
    assert lg.head() == GENESIS_PREV and lg.count() == 0
    with pytest.raises(LedgerError, match="genesis"):
        lg.append("ruling", {})
    g = lg.genesis(chain_id=133, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    assert g.body["publicKey"] == Signer(KEY).public_key
    with pytest.raises(LedgerError, match="genesis"):
        lg.genesis(chain_id=133, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    lg.close()


def test_entries_chain_and_a_clean_ledger_verifies(ledger: Ledger) -> None:
    for i in range(5):
        _ruling(ledger, i)
    entries = list(ledger)
    assert [e.seq for e in entries] == list(range(6))
    assert all(b.prev == a.hash for a, b in itertools.pairwise(entries))
    v = verify(entries, Signer(KEY).public_key)
    assert v.ok and v.head == ledger.head() and v.count == 6


def test_deleting_a_losing_entry_breaks_the_chain(ledger: Ledger) -> None:
    for i in range(4):
        _ruling(ledger, i)
    rows = _rows(ledger)
    del rows[2]
    v = verify(_rewrite(ledger, rows))
    assert not v.ok and any("does not chain" in p for p in v.problems)


def test_softening_an_entry_after_the_fact_is_caught(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    rows = _rows(ledger)
    rows[1]["body"]["refused"] = False
    v = verify(_rewrite(ledger, rows))
    assert not v.ok and any("hash does not match" in p for p in v.problems)


def test_editing_a_field_and_recomputing_the_hash_still_fails_on_the_signature(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    rows = _rows(ledger)
    rows[1]["body"]["approvedAmountIn"] = "5"
    _rehash(rows[1])
    v = verify(_rewrite(ledger, rows))
    assert not v.ok and any("signature does not verify" in p for p in v.problems)


def test_an_entry_signed_with_another_key_is_caught(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    rows = _rows(ledger)
    rows[1]["body"]["approvedAmountIn"] = "5"
    _rehash(rows[1])
    rows[1]["sig"] = Signer(bytes([9] * 32)).sign(rows[1]["hash"])
    v = verify(_rewrite(ledger, rows))
    assert not v.ok and any("genesis key" in p for p in v.problems)


def test_a_whole_record_resigned_with_another_key_fails_against_the_pinned_key(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    other = Signer(bytes([9] * 32))
    rows = _rows(ledger)
    rows[0]["body"]["publicKey"] = other.public_key
    prev = GENESIS_PREV
    for r in rows:
        r["prev"] = prev
        _rehash(r)
        r["sig"] = other.sign(r["hash"])
        prev = r["hash"]
    entries = _rewrite(ledger, rows)
    assert verify(entries).ok, "consistent on its own, which is why the key is pinned and the root anchored"
    assert not verify(entries, Signer(KEY).public_key).ok


def test_stripping_the_signature_is_caught(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    rows = _rows(ledger)
    rows[1]["sig"] = ""
    v = verify(_rewrite(ledger, rows))
    assert not v.ok and any("signature" in p for p in v.problems)


def test_reordering_two_entries_is_caught(ledger: Ledger) -> None:
    _ruling(ledger, 1)
    _ruling(ledger, 2)
    rows = _rows(ledger)
    rows[1], rows[2] = rows[2], rows[1]
    assert not verify(_rewrite(ledger, rows)).ok


def test_appending_a_forged_entry_to_a_real_chain_is_caught(ledger: Ledger) -> None:
    _ruling(ledger, 0)
    rows = _rows(ledger)
    forged = dict(rows[-1], seq="2", prev=rows[-1]["hash"], body={"approvedAmountIn": "999", "refused": False})
    _rehash(forged)
    v = verify(_rewrite(ledger, [*rows, forged]))
    assert not v.ok and any("signature" in p for p in v.problems)


def test_a_rebuild_by_the_key_holder_verifies_which_is_why_roots_are_anchored(ledger: Ledger, tmp_path: Path) -> None:
    _ruling(ledger, 1)
    rebuilt = Ledger(tmp_path / "rebuilt", Signer(KEY))
    rebuilt.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    rebuilt.append("ruling", {"approvedAmountIn": 999, "refused": False})
    assert verify(list(rebuilt), Signer(KEY).public_key).ok
    rebuilt.close()


def test_an_unknown_kind_and_time_running_backwards_are_refused(tmp_path: Path) -> None:
    lg = Ledger(tmp_path / "r", Signer(KEY), clock(["2026-11-28T10:00:00Z", "2026-11-28T09:00:00Z"]))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    with pytest.raises(LedgerError, match="backwards"):
        lg.append("ruling", {})
    with pytest.raises(LedgerError, match="kind"):
        lg.append("trade", {})
    lg.close()


def test_a_void_is_the_only_correction_and_names_what_it_withdraws(ledger: Ledger) -> None:
    bad = _ruling(ledger, 1)
    v = ledger.void(bad.seq, "the snapshot named the wrong pool")
    assert v.body == {"voids": str(bad.seq), "reason": "the snapshot named the wrong pool"}
    assert ledger.entry(bad.seq) == bad
    with pytest.raises(LedgerError):
        ledger.void(0, "genesis cannot be withdrawn")


# ------------------------------------------------------------------------------------------------ defects, fixed


def test_one_chain_runs_through_midnight(tmp_path: Path) -> None:
    """The governor's defect: each day's file restarted at genesis while the process kept yesterday's head."""
    times = ["2026-11-28T23:59:58Z", "2026-11-28T23:59:59Z", "2026-11-29T00:00:00Z", "2026-11-29T00:00:01Z"]
    lg = Ledger(tmp_path / "r", Signer(KEY), clock(times))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    for i in range(3):
        _ruling(lg, i)
    assert [f.name for f in lg.files()] == ["2026-11-28.jsonl", "2026-11-29.jsonl"]
    entries = list(lg)
    assert entries[2].prev == entries[1].hash, "the first entry after midnight links to the last before it"
    assert verify(entries, Signer(KEY).public_key).ok
    lg.close()
    again = Ledger(tmp_path / "r", Signer(KEY), clock(["2026-11-29T00:00:02Z"]))
    assert again.head() == entries[-1].hash and again.count() == 4
    again.close()


def test_the_head_and_count_are_kept_not_rescanned(ledger: Ledger, monkeypatch: pytest.MonkeyPatch) -> None:
    """Horos re-read the file on every append; here a thousand appends never read it."""

    def no_reads(*_: object, **__: object) -> None:
        raise AssertionError("append read the ledger")

    import daruma_core.ledger.chain as chain

    monkeypatch.setattr(chain, "read_lines", no_reads)
    monkeypatch.setattr(chain, "read_record", no_reads)
    for i in range(1_000):
        _ruling(ledger, i)
    assert ledger.count() == 1_001


def test_a_torn_last_line_is_set_aside_and_reported(tmp_path: Path) -> None:
    lg = Ledger(tmp_path / "r", Signer(KEY))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    good = _ruling(lg, 1)
    lg.close()
    day = lg.files()[0]
    with day.open("a", encoding="utf-8") as fh:
        fh.write('{"seq":"2","kind":"rul')  # the process died mid-write
    reopened = Ledger(tmp_path / "r", Signer(KEY))
    assert reopened.count() == 2 and reopened.head() == good.hash
    assert reopened.torn and "set aside" in reopened.torn[0]
    assert day.with_suffix(".jsonl.torn").read_text(encoding="utf-8").startswith('{"seq":"2"')
    assert verify(list(reopened), Signer(KEY).public_key).ok
    reopened.append("ruling", {"approvedAmountIn": 2})
    assert verify(list(reopened), Signer(KEY).public_key).ok
    reopened.close()


def test_a_second_writer_is_refused_in_this_process_and_in_another(ledger: Ledger) -> None:
    with pytest.raises(LedgerError, match="already holds"):
        Ledger(ledger.dir, Signer(KEY))
    script = (
        "import sys; from pathlib import Path; from daruma_core.ledger.chain import Ledger, Signer, LedgerError\n"
        "try:\n    Ledger(Path(sys.argv[1]), Signer(bytes(range(32))))\nexcept LedgerError as e:\n    print(e)\n"
    )
    out = subprocess.run([sys.executable, "-c", script, str(ledger.dir)], capture_output=True, text=True, timeout=60)
    assert "another process is writing this ledger" in out.stdout, out.stderr


def test_the_lock_is_released_with_the_process(tmp_path: Path) -> None:
    script = (
        "import sys; from pathlib import Path; from daruma_core.ledger.chain import Ledger, Signer\n"
        "Ledger(Path(sys.argv[1]), Signer(bytes(range(32)))).genesis(chain_id=1, vault='0x' + '1' * 40,"
        " book='0x' + '2' * 40, policy_hash='0' * 64)\n"
        "import os; os._exit(0)  # dies holding the lock, without closing anything\n"
    )
    done = subprocess.run([sys.executable, "-c", script, str(tmp_path / "r")], capture_output=True, timeout=60)
    assert done.returncode == 0, done.stderr
    again = Ledger(tmp_path / "r", Signer(KEY))
    assert again.count() == 1
    again.close()


def test_a_ledger_refuses_any_key_but_the_one_its_genesis_published(ledger: Ledger, tmp_path: Path) -> None:
    ledger.close()
    with pytest.raises(LedgerError, match="genesis entry published"):
        Ledger(ledger.dir, Signer(bytes([9] * 32)))
    with pytest.raises(LedgerError, match="no signing key"):
        Signer.load(tmp_path / "missing.key")
    made = Signer.create(tmp_path / "new.key")
    assert Signer.load(tmp_path / "new.key").public_key == made.public_key
    with pytest.raises(FileExistsError):
        Signer.create(tmp_path / "new.key")
    reopened = Ledger(ledger.dir, Signer(KEY))
    assert reopened.count() == 1
    reopened.close()


def test_a_line_torn_inside_a_korean_character_is_set_aside(tmp_path: Path) -> None:
    lg = Ledger(tmp_path / "r", Signer(KEY))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="00" * 32)
    lg.append("decision", {"text": "매수"})
    lg.close()
    day = lg.files()[0]
    whole = '{"seq":"2","text":"매수"}'.encode()
    with day.open("ab") as fh:
        fh.write(whole[: whole.index("수".encode()) + 1])  # cut inside the last character's three bytes
    again = Ledger(tmp_path / "r", Signer(KEY))
    assert again.count() == 2 and again.torn
    assert verify_directory(again.dir, Signer(KEY).public_key).ok
    again.close()


def test_a_failed_write_is_undone_and_further_writes_are_refused(
    ledger: Ledger, monkeypatch: pytest.MonkeyPatch
) -> None:
    _ruling(ledger, 1)
    day = ledger.files()[-1]
    size = day.stat().st_size
    real = os.fsync
    monkeypatch.setattr(os, "fsync", lambda fd: (_ for _ in ()).throw(OSError(28, "No space left on device")))
    with pytest.raises(LedgerError, match="undone"):
        _ruling(ledger, 2)
    monkeypatch.setattr(os, "fsync", real)
    assert day.stat().st_size == size, "the partial line was cut back off"
    with pytest.raises(LedgerError, match="refuses writes"):
        _ruling(ledger, 3)
    ledger.close()
    again = Ledger(ledger.dir, Signer(KEY))
    assert again.count() == 2
    again.append("ruling", {"approvedAmountIn": 3})
    assert verify_directory(again.dir, Signer(KEY).public_key).ok
    again.close()


# the same edits the browser verifier's tests make (packages/verify/test/ledger.test.ts, EDITS)
EDITS = [
    ("seq written as a number", lambda line: re.sub(r'"seq":"(\d+)"', r'"seq":\1', line)),
    ("seq with a leading zero", lambda line: re.sub(r'"seq":"(\d+)"', r'"seq":"0\1"', line)),
    ("an upper-case signature", lambda line: re.sub(r'"sig":"([0-9a-f]+)"', lambda m: f'"sig":"{m[1].upper()}"', line)),
    ("an extra field outside the hash", lambda line: line[:-1] + ',"display":"FORGED"}'),
    ("whitespace added", lambda line: line.replace('"kind":', '"kind": ', 1)),
    ("a duplicated key", lambda line: line.replace('"kind":', '"kind":"genesis","kind":', 1)),
]


@pytest.mark.parametrize(("name", "edit"), EDITS, ids=[e[0] for e in EDITS])
def test_both_verifiers_reject_the_same_hand_edits(ledger: Ledger, name: str, edit: Callable[[str], str]) -> None:
    for i in range(3):
        _ruling(ledger, i)
    day = ledger.files()[0]
    lines = day.read_text(encoding="utf-8").split("\n")
    lines[2] = edit(lines[2])
    day.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    assert not verify_directory(ledger.dir, Signer(KEY).public_key).ok, name


@pytest.mark.parametrize(
    "junk",
    ['{"seq":"1"}', "[1,2]", "not json",
     '{"seq":"1","kind":"ruling","at":"x","body":{"x":NaN},"prev":"","hash":"","sig":""}',
     '{"seq":"1","kind":"ruling","at":"2026-11-28T00:00:00Z","body":{"t":"\\ud800"},"prev":"","hash":"","sig":""}'],
)  # fmt: skip
def test_verification_reports_junk_and_never_raises(ledger: Ledger, junk: str) -> None:
    with ledger.files()[0].open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(junk + "\n")
    v = verify_directory(ledger.dir)
    assert not v.ok and v.problems


def test_every_line_is_the_canonical_form_any_verifier_recomputes(ledger: Ledger) -> None:
    _ruling(ledger, 3)
    for f in ledger.files():
        for line in f.read_text(encoding="utf-8").splitlines():
            assert Entry.parse(line).line() == line


# ------------------------------------------------------------------------------------------------ period roots


def _anchors(entries: list[Entry], cuts: list[int]) -> list[Anchored]:
    out: list[Anchored] = []
    start, prev = 0, "0x" + "00" * 32
    for i, cut in enumerate(cuts):
        root = "0x" + entries[cut].hash
        out.append(Anchored(i, root, start, cut, prev, "0x" + "aa" * 32, 100 + i))
        start, prev = cut + 1, root
    return out


def test_ranges_are_contiguous_and_rooted_in_the_last_entrys_hash(ledger: Ledger) -> None:
    for i in range(6):
        _ruling(ledger, i)
    entries = list(ledger)
    r = next_range(entries, [])
    assert r is not None and (r.from_record, r.to_record) == (0, 6) and r.root == "0x" + entries[6].hash
    anchored = _anchors(entries, [3, 6])
    assert verify_anchors(entries, anchored) == ()
    assert next_range(entries, anchored) is None
    _ruling(ledger, 7)
    nxt = next_range(list(ledger), anchored)
    assert nxt is not None and (nxt.from_record, nxt.to_record) == (7, 7)
    assert anchor_terms(nxt, list(ledger)) == {"kind": "anchor", "root": nxt.root, "fromRecord": 7, "toRecord": 7}
    with pytest.raises(AnchorError):
        anchor_terms(dataclasses.replace(nxt, root="0x" + "00" * 32), list(ledger))


def test_an_altered_or_truncated_record_fails_against_its_anchors(ledger: Ledger) -> None:
    for i in range(6):
        _ruling(ledger, i)
    entries = list(ledger)
    anchored = _anchors(entries, [2, 6])
    rows = _rows(ledger)
    rows[4]["body"]["refused"] = True
    prev = rows[3]["hash"]
    for r in rows[4:]:
        r["prev"] = prev
        _rehash(r)
        prev = r["hash"]
    problems = verify_anchors(_rewrite(ledger, rows), anchored)
    assert any("not the record's hash at entry 6" in p for p in problems)
    assert any("truncated" in p for p in verify_anchors(entries[:5], anchored))
    gap = [anchored[0], Anchored(1, anchored[1].root, 4, 6, anchored[0].root, "0x" + "aa" * 32, 101)]
    assert any("starts at record 4" in p for p in verify_anchors(entries, gap))
