"""The paper launcher's guards (F1's security review): a run never sits inside the repository; a stop ends only a
process that is still the one it started; the state file names configurations instead of copying their secrets."""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

import pytest

from daruma_core.paper import launch
from daruma_core.paper.launch import REPO, LaunchError, created_at, start, stop_pid


def test_a_run_inside_the_repository_is_refused_before_anything_starts() -> None:
    with pytest.raises(LaunchError, match="inside the repository"):
        start(REPO / "paper-run")
    assert not (REPO / "paper-run").exists()


def _sleeper() -> subprocess.Popen[bytes]:
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0  # type: ignore[attr-defined]
    return subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], creationflags=flags,
                            start_new_session=sys.platform != "win32")  # fmt: skip


def test_a_stop_ends_only_the_process_it_started() -> None:
    proc = _sleeper()
    try:
        created = created_at(proc.pid)
        assert created is not None
        # a PID whose creation time differs is someone else's: left alone
        assert stop_pid(proc.pid, "not when it was started") is False
        assert proc.poll() is None
        assert stop_pid(proc.pid, None) is False
        assert proc.poll() is None
        assert stop_pid(proc.pid, created) is True
        deadline = time.time() + 30
        while proc.poll() is None and time.time() < deadline:
            time.sleep(0.2)
        assert proc.poll() is not None, "the process it started is stopped"
        assert stop_pid(proc.pid, created) is False, "and a stopped one is not stopped again"
    finally:
        if proc.poll() is None:
            proc.kill()


def test_the_state_names_a_configuration_and_never_copies_its_secrets(tmp_path: Path) -> None:
    launch.SPECS.clear()
    proc_pid = launch._spawn("probe", [sys.executable, "-c", "pass"], tmp_path, {"GATEWAY_TOKEN": "s" * 64},
                             tmp_path / "logs", "gateway")  # fmt: skip
    try:
        spec = launch.SPECS["probe"]
        assert spec["config"] == "gateway"
        assert "env" not in spec and "s" * 64 not in repr(spec)
        assert proc_pid in launch.CREATED
    finally:
        launch.SPECS.clear()


def test_the_record_survives_a_stop_that_could_not_check_a_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    state = {"pids": {"node": 999_991, "agent": 999_992}, "created": {"node": "t1", "agent": "t2"}}
    (tmp_path / "paper.json").write_text(json.dumps(state), encoding="utf-8")

    def ask(pid: int) -> str | None:
        if pid == 999_991:
            raise launch.Unknown("the system could not be asked")
        return None  # gone

    monkeypatch.setattr(launch, "created_at", ask)
    with pytest.raises(LaunchError, match="Run stop again"):
        launch.stop(tmp_path)
    kept = json.loads((tmp_path / "paper.json").read_text(encoding="utf-8"))
    assert kept["pids"] == {"node": 999_991}, "only the process it could not check is kept for the next stop"
    monkeypatch.setattr(launch, "created_at", lambda pid: None)
    assert launch.stop(tmp_path) == ["node (999991: already gone, or no longer ours, left alone)"]
    assert not (tmp_path / "paper.json").exists()
