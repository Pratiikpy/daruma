"""PRD W5: a replay of the record reproduces every ruling byte for byte from the snapshot it names, and says which ones
it cannot, and why."""

from __future__ import annotations

import dataclasses
import json
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from daruma_core.hashing import canonical_json
from daruma_core.kernel.kernel import facts_hash, facts_plain, rule
from daruma_core.kernel.types import Protection
from daruma_core.ledger.chain import Ledger, Signer, read_record
from daruma_core.ledger.recorder import Recorder
from daruma_core.ledger.replay import facts_from_plain, replay_directory
from kbuild import facts, proposal, vault

NOW = facts().now


def _clock() -> Iterator[str]:
    for minute in range(0, 600):
        yield f"2026-11-29T{10 + minute // 60:02d}:{minute % 60:02d}:00Z"


@pytest.fixture
def record(tmp_path: Path) -> Path:
    times = _clock()
    lg = Ledger(tmp_path / "r", Signer(bytes(range(32))), clock=lambda: next(times))
    lg.genesis(chain_id=177, vault="0x" + "00" * 20, book="0x" + "00" * 20, policy_hash="00" * 32)
    rec = Recorder(lg)
    cases = [
        (proposal(), facts()),  # approved whole
        (
            proposal(),
            dataclasses.replace(facts(), protections=(Protection("StoplossGuard", "2 stoplosses", NOW + 60),)),
        ),
        (proposal(), facts(proposal(), vault=vault(size_tier_bps=2_500))),  # narrowed by the calibration tier
    ]
    outcomes = []
    for p, f in cases:
        snap = rec.snapshot(f, facts_hash(f))
        r = rule(p, f)
        rec.ruling(r, snap.seq)
        outcomes.append((r.approved, r.approved_amount_in == p.amount_in))
    # the three kinds a replay must reproduce: approved whole, refused, narrowed
    assert outcomes == [(True, True), (False, False), (True, False)], outcomes
    lg.close()
    return tmp_path / "r"


def test_every_ruling_is_reproduced_byte_for_byte(record: Path) -> None:
    report = replay_directory(record)
    assert report.ok, report.differences
    assert report.rulings == report.reproduced == 3


def test_a_window_replays_only_its_rulings(record: Path) -> None:
    # genesis at 10:00, then snapshot and ruling pairs at 10:01 and 10:02, 10:03 and 10:04, 10:05 and 10:06
    assert replay_directory(record, since="2026-11-29T10:03:00Z", until="2026-11-29T10:05:00Z").rulings == 1
    assert replay_directory(record, since="2026-11-29T11:00:00Z").rulings == 0


def test_the_decoder_reads_back_exactly_what_was_recorded() -> None:
    f = dataclasses.replace(
        facts(), protections=(Protection("CooldownPeriod", "Cooldown period for 30 minutes.", NOW + 9, "0xab"),)
    )
    back = facts_from_plain(json.loads(canonical_json(facts_plain(f))))
    assert facts_hash(back) == facts_hash(f)
    assert back == f


def _rewrite(record: Path, change: Callable[[dict[str, Any]], str]) -> None:
    for day in record.glob("*.jsonl"):
        lines = day.read_text(encoding="utf-8").splitlines()
        day.write_text("\n".join(change(json.loads(x)) for x in lines) + "\n", encoding="utf-8", newline="\n")


def test_a_snapshot_changed_after_the_fact_is_caught_before_any_ruling_is_compared(record: Path) -> None:
    def bump(e: dict[str, Any]) -> str:
        if e["kind"] == "snapshot" and e["seq"] == "1":
            e["body"]["facts"]["now"] = str(int(e["body"]["facts"]["now"]) + 1)
        return json.dumps(e, separators=(",", ":"), sort_keys=True, ensure_ascii=False)

    _rewrite(record, bump)
    report = replay_directory(record)
    assert not report.ok
    assert report.differences[0]["why"] == "snapshot 1 does not hash to its factsHash"


def test_a_ruling_that_was_not_the_kernels_is_caught(record: Path) -> None:
    def forge(e: dict[str, Any]) -> str:
        if e["kind"] == "ruling" and e["seq"] == "2":
            e["body"]["approvedAmountIn"] = str(int(e["body"]["approvedAmountIn"]) * 2)
        return json.dumps(e, separators=(",", ":"), sort_keys=True, ensure_ascii=False)

    _rewrite(record, forge)
    report = replay_directory(record)
    assert [d["seq"] for d in report.differences] == [2]
    assert report.differences[0]["why"] == "the ruling made again differs from the one recorded"


def test_the_command_line_replays_and_verifies(record: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from daruma_core.ledger.__main__ import main

    assert main(["replay", str(record)]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out == {"ok": True, "rulings": 3, "reproduced": 3, "differences": []}
    assert main(["verify", str(record)]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True


def test_the_downloaded_record_is_read_as_one_file(
    record: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Z6: the site serves the day files joined into one; the command on the screen names that file."""
    from daruma_core.ledger.__main__ import main

    joined = tmp_path / "daruma-record.jsonl"
    joined.write_bytes(b"".join(f.read_bytes() for f in sorted(record.glob("????-??-??.jsonl"))))
    assert main(["verify", str(joined)]) == 0
    assert json.loads(capsys.readouterr().out)["count"] > 0
    assert main(["replay", str(joined)]) == 0
    assert json.loads(capsys.readouterr().out)["reproduced"] == 3


def test_nothing_checked_is_not_a_pass(record: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Z6: an empty folder, a missing path or a window with no ruling in it answers not ok, with the reason."""
    from daruma_core.ledger.__main__ import main

    empty = tmp_path / "empty"
    empty.mkdir()
    assert main(["verify", str(empty)]) == 1
    assert json.loads(capsys.readouterr().out)["problems"] == ["the record holds no entries"]
    assert main(["replay", str(tmp_path / "missing.jsonl")]) == 1
    assert "there is no record" in json.loads(capsys.readouterr().out)["error"]
    assert main(["replay", str(record), "--since", "1999-01-01T00:00:00Z", "--until", "1999-01-02T00:00:00Z"]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and out["rulings"] == 0 and "no ruling in the record" in out["error"]


def test_one_ruling_is_replayed_by_its_entry(record: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Z6: a decision's page names its ruling by entry; a window bounded by one second on both sides holds nothing,
    because ``--until`` itself is outside the window."""
    from daruma_core.ledger.__main__ import main

    seqs = [e.seq for e in read_record(record)[0] if e.kind == "ruling"]
    for seq in seqs:
        assert main(["replay", str(record), "--seq", str(seq)]) == 0
        assert json.loads(capsys.readouterr().out) == {"ok": True, "rulings": 1, "reproduced": 1, "differences": []}
    snapshot = next(e.seq for e in read_record(record)[0] if e.kind == "snapshot")
    assert main(["replay", str(record), "--seq", str(snapshot)]) == 1
    assert json.loads(capsys.readouterr().out)["error"] == f"entry {snapshot} of the record is not a ruling"


def test_a_record_is_not_called_the_agents_unless_its_signer_is_pinned(
    record: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """F7 security review, M5: a record forged whole verifies against itself, so the verifier says whose it is only when
    the key is given or the anchors on chain are checked."""
    from daruma_core.ledger.__main__ import main
    from daruma_core.ledger.chain import read_record

    assert main(["verify", str(record)]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True and out["authenticated"] is False
    assert out["how"].startswith("not checked")
    entries, _ = read_record(record)
    key = str(entries[0].body["publicKey"])
    assert main(["verify", str(record), "--key", key]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["authenticated"] is True and out["how"] == "the key given"
    assert main(["verify", str(record), "--key", "0" * 64]) == 1
    assert json.loads(capsys.readouterr().out)["authenticated"] is False
    assert main(["verify", str(record), "--rpc", "http://127.0.0.1:9"]) == 1
    assert "--vault" in json.loads(capsys.readouterr().out)["error"]
    # a chain that cannot be asked: a verdict, not a crash, and never authenticated on that ground
    assert main(["verify", str(record), "--rpc", "http://127.0.0.1:9", "--vault", "0x" + "1" * 40]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and out["authenticated"] is False and out["how"] == "the anchors on chain"
    assert any("could not be read" in p for p in out["problems"])
