"""PRD D1 on the desk: the spread watch the recorder writes is the module's own figures for the named frame (anyone with
the frame reproduces them with ``python -m daruma_core.execution``); the hypothesis verdicts beside it come only from
a research record that verifies; the file is replaced whole."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import pytest

from daruma_core.evidence.__main__ import HISTORY, view_once
from daruma_core.evidence.store import frames
from daruma_core.execution.__main__ import main
from daruma_core.execution.view import latest_verdicts, spread_view, write_view

EVIDENCE = Path(__file__).resolve().parents[2] / "evidence"
RAW = EVIDENCE / "raw" / "177"
REGISTRY = EVIDENCE / "registry" / "record"


def _recorded() -> list[dict[str, Any]]:
    return [f for f in frames(RAW) if "pools" in f and "atMs" in f]


def test_the_view_is_the_modules_own_figures_for_the_named_frame(capsys: pytest.CaptureFixture[str]) -> None:
    recorded = _recorded()
    frame = recorded[-1]
    verdicts, state = latest_verdicts(REGISTRY)
    view = spread_view(frame, recorded[-HISTORY - 1 : -1], verdicts, state, 100)
    assert main([str(RAW), "--at", str(frame["atMs"])]) == 0
    cli = json.loads(capsys.readouterr().out)
    assert view["frame"] == frame["hash"]
    assert view["atMs"] == int(frame["atMs"]) and isinstance(view["atMs"], int)
    assert isinstance(view["block"], int)
    assert len(view["rows"]) == len(cli) == 3
    keep = {"hypothesis"}
    for row, ref in zip(view["rows"], cli, strict=True):
        # the CLI decides without a verdict; every figure is the same
        mine = {k: v for k, v in row.items() if k not in keep | {"action"}}
        theirs = {k: v for k, v in ref.items() if k != "action"}
        assert json.loads(json.dumps(mine, default=str)) == json.loads(json.dumps(theirs, default=str))


def test_verdicts_come_from_the_verified_research_record() -> None:
    verdicts, state = latest_verdicts(REGISTRY)
    assert state["verified"] is True
    assert set(verdicts) == {"below-world-hsk", "below-world-eth", "below-world-btc"}
    view = spread_view(_recorded()[-1], [], verdicts, state, 100)
    assert {r["hypothesis"]["outcome"] for r in view["rows"]} == {"insufficient data"}
    # nothing survived, so nothing may be traded, whatever the edge
    assert all(r["action"] in ("watch", "stand down") for r in view["rows"])


def test_a_tampered_record_gives_no_verdicts(tmp_path: Path) -> None:
    copy = tmp_path / "record"
    shutil.copytree(REGISTRY, copy, ignore=shutil.ignore_patterns("*.lock"))
    day = sorted(copy.glob("*.jsonl"))[-1]
    day.write_text(day.read_text(encoding="utf-8").replace("insufficient data", "survived", 1), encoding="utf-8")
    verdicts, state = latest_verdicts(copy)
    assert verdicts == {}
    assert state["verified"] is False and "hash" in state["why"]
    view = spread_view(_recorded()[-1], [], verdicts, state, 100)
    assert all(r["hypothesis"] is None and r["action"] != "trade" for r in view["rows"])


def test_a_missing_record_is_said_and_the_figures_still_shown(tmp_path: Path) -> None:
    verdicts, state = latest_verdicts(tmp_path / "nothing")
    assert verdicts == {} and state == {"verified": False, "why": "no research record"}
    assert len(spread_view(_recorded()[-1], [], verdicts, state, 100)["rows"]) == 3


def test_the_recorder_hands_the_view_the_frame_as_stored(tmp_path: Path) -> None:
    """In the recorder the frame holds objects the store turns into JSON; the view must get the stored form."""
    from daruma_core.evidence.__main__ import write_spread
    from daruma_core.hashing import canonical_json

    frame = _recorded()[-1]
    out = tmp_path / "raw"
    shutil.copytree(REGISTRY, tmp_path / "registry" / "record", ignore=shutil.ignore_patterns("*.lock"))
    write_spread(out, json.loads(canonical_json(frame)), [])
    view = json.loads((tmp_path / "view" / "spread.json").read_text(encoding="utf-8"))
    assert view["frame"] == frame["hash"] and len(view["rows"]) == 3


def test_the_file_is_replaced_whole(tmp_path: Path) -> None:
    path = tmp_path / "view" / "spread.json"
    write_view(path, {"a": 1})
    write_view(path, {"a": 2})
    assert json.loads(path.read_text(encoding="utf-8")) == {"a": 2}
    assert [p.name for p in path.parent.iterdir()] == ["spread.json"]


def test_view_once_writes_from_the_latest_recorded_frame(tmp_path: Path) -> None:
    out = tmp_path / "raw"
    shutil.copytree(RAW, out / "177")
    shutil.copytree(REGISTRY, tmp_path / "registry" / "record", ignore=shutil.ignore_patterns("*.lock"))
    assert view_once(out) == 0
    view = json.loads((tmp_path / "view" / "spread.json").read_text(encoding="utf-8"))
    assert view["frame"] == _recorded()[-1]["hash"]
    assert view["registry"]["verified"] is True
