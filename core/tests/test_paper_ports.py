"""The launcher checks its ports before it starts anything (F1): a taken port is named, and nothing is started."""

from __future__ import annotations

import socket
from pathlib import Path

import pytest

from daruma_core.paper import launch


def _listener() -> tuple[socket.socket, int]:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    s.listen(1)
    return s, s.getsockname()[1]


def test_a_taken_port_is_named_and_a_free_one_is_not() -> None:
    s, port = _listener()
    with s:
        free = socket.socket()
        free.bind(("127.0.0.1", 0))
        spare = free.getsockname()[1]
        free.close()
        assert launch.ports_taken({"gateway": port, "app": spare}) == [f"gateway (127.0.0.1:{port})"]


def test_start_refuses_before_forking_when_a_port_is_taken(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    s, port = _listener()
    with s:
        monkeypatch.setitem(launch.PORTS, "gateway", port)

        def no_spawn(*_a: object, **_k: object) -> int:
            raise AssertionError("nothing may start while a port is taken")

        monkeypatch.setattr(launch, "_spawn", no_spawn)
        monkeypatch.setattr(launch, "Rpc", no_spawn)
        with pytest.raises(launch.LaunchError, match=rf"gateway \(127.0.0.1:{port}\).*nothing was started"):
            launch.start(tmp_path / "run")
