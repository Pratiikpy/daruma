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
from daruma_core.ledger.chain import Ledger, Signer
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
