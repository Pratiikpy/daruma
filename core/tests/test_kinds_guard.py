"""The test session's kinds are enforced (F5, PRD Q10): a test that starts a fork or reads a real network without its
marker fails, so the README's count of tests by kind is the count of what the tests do (`tests/conftest.py`)."""

from __future__ import annotations

import re
from typing import Any

import pytest

import conftest
import fork
from daruma_core.chain.reader import Rpc


class _Item:
    def __init__(self, *markers: str) -> None:
        self.nodeid = "tests/test_x.py::test_y"
        self._markers = set(markers)
        self.fixturenames: list[str] = []

    def get_closest_marker(self, name: str) -> Any:
        return object() if name in self._markers else None


@pytest.fixture
def as_test(monkeypatch: pytest.MonkeyPatch) -> Any:
    def use(*markers: str) -> None:
        monkeypatch.setattr(conftest, "_current", _Item(*markers))

    return use


def test_a_fork_started_in_an_unmarked_test_is_refused(as_test: Any) -> None:
    as_test()
    assert fork.GUARD is not None
    with pytest.raises(RuntimeError, match=re.escape("starts a fork but is not marked @pytest.mark.fork")):
        fork.GUARD("fork")
    as_test("fork")
    fork.GUARD("fork")


def test_a_real_endpoint_opened_in_an_unmarked_test_is_refused(as_test: Any) -> None:
    as_test()
    unmarked = re.escape("opens https://mainnet.hsk.xyz but is not marked @pytest.mark.live")
    with pytest.raises(RuntimeError, match=unmarked):
        Rpc("https://mainnet.hsk.xyz")
    # a local fork's endpoint is no real network
    Rpc("http://127.0.0.1:8545")
    as_test("live")
    Rpc("https://mainnet.hsk.xyz")


class _Def:
    def __init__(self, baseid: str, argname: str) -> None:
        self.baseid = baseid
        self.argname = argname


class _Info:
    def __init__(self, defs: dict[str, list[_Def]]) -> None:
        self.name2fixturedefs = defs


def test_a_test_sharing_a_fixture_that_forked_must_be_marked_too(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(conftest, "_fixture_kinds", {"tests/test_deploy.py::mainnet": {"fork"}})
    item = _Item()
    item.fixturenames = ["mainnet", "tmp_path"]
    item._fixtureinfo = _Info({"mainnet": [_Def("tests/test_deploy.py", "mainnet")]})  # type: ignore[attr-defined]
    with pytest.raises(
        RuntimeError, match=r"uses tests/test_deploy.py::mainnet, which does fork, but is not marked fork"
    ):
        conftest.pytest_runtest_setup(item)  # type: ignore[arg-type]
    marked = _Item("fork")
    marked.fixturenames = ["mainnet"]
    marked._fixtureinfo = _Info({"mainnet": [_Def("tests/test_deploy.py", "mainnet")]})  # type: ignore[attr-defined]
    conftest.pytest_runtest_setup(marked)  # type: ignore[arg-type]


def test_a_fixture_of_the_same_name_in_another_module_is_not_that_fork(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(conftest, "_fixture_kinds", {"tests/test_deploy.py::mainnet": {"fork"}})
    item = _Item()
    item.fixturenames = ["mainnet"]
    item._fixtureinfo = _Info({"mainnet": [_Def("tests/test_v2.py", "mainnet")]})  # type: ignore[attr-defined]
    conftest.pytest_runtest_setup(item)  # type: ignore[arg-type]


class _Report:
    def __init__(self) -> None:
        self.passed = True
        self.outcome = "passed"
        self.longrepr: object = None


class _Outcome:
    def __init__(self, report: _Report) -> None:
        self._report = report

    def get_result(self) -> _Report:
        return self._report


class _Call:
    when = "call"


def _report_for(item: _Item, did: set[str], monkeypatch: pytest.MonkeyPatch) -> _Report:
    monkeypatch.setattr(conftest, "_did", did)
    report = _Report()
    hook = conftest.pytest_runtest_makereport(item, _Call())  # type: ignore[arg-type]
    next(hook)
    with pytest.raises(StopIteration):
        hook.send(_Outcome(report))
    return report


def test_a_passing_test_marked_for_what_it_never_did_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    over = _report_for(_Item("fork"), set(), monkeypatch)
    assert over.outcome == "failed" and "is marked fork but never did it" in str(over.longrepr)
    honest = _report_for(_Item("fork", "live"), {"fork", "live"}, monkeypatch)
    assert honest.outcome == "passed"
