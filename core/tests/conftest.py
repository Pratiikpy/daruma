"""The test session's kinds (F5, PRD Q10): a test that starts a fork of HSK Chain is marked `fork`, and one that reads
a real network (HSK Chain's public RPC or the exchanges' order books) is marked `live`. The markers are not taken on
trust, either way: starting a fork or opening a real endpoint in a test without its marker fails that test, and a
passing test marked for something it never did fails too. So the README's count of tests by kind is the count of what
the tests do."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

import fork
from daruma_core.chain import reader
from daruma_core.reference import venues

KINDS = ("fork", "live")

_current: pytest.Item | None = None
_current_fixture: str | None = None
# what the running test has done, directly or through a fixture it uses
_did: set[str] = set()
# a fixture is known by where it is defined and its name: two modules may each have a fixture called `mainnet`, one
# that forks and one that reads the real chain. Each fixture seen to fork or read a real network, with what it did
_fixture_kinds: dict[str, set[str]] = {}


def _key(fixturedef: Any) -> str:
    return f"{fixturedef.baseid}::{fixturedef.argname}"


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "fork: starts a local fork of HSK Chain (anvil)")
    config.addinivalue_line("markers", "live: reads a real network: HSK Chain's public RPC or exchanges' order books")


def _require(kind: str, what: str) -> None:
    item = _current
    if item is None:
        return
    if item.get_closest_marker(kind) is None:
        raise RuntimeError(f"{item.nodeid} {what} but is not marked @pytest.mark.{kind}")
    _did.add(kind)
    if _current_fixture is not None:
        _fixture_kinds.setdefault(_current_fixture, set()).add(kind)


def _used_fixtures(item: pytest.Item) -> set[str]:
    defs = getattr(getattr(item, "_fixtureinfo", None), "name2fixturedefs", {})
    return {_key(d[-1]) for name in getattr(item, "fixturenames", ()) if (d := defs.get(name))}


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_setup(item: pytest.Item) -> None:
    global _current
    _current = item
    _did.clear()
    # a fixture shared by several tests forks or connects once; every test that uses it does so all the same
    for fixture in sorted(_used_fixtures(item)):
        for kind in sorted(_fixture_kinds.get(fixture, set())):
            if item.get_closest_marker(kind) is None:
                raise RuntimeError(f"{item.nodeid} uses {fixture}, which does {kind}, but is not marked {kind}")
            _did.add(kind)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[None]) -> Generator[None, Any, None]:
    outcome = yield
    report = outcome.get_result()
    if call.when != "call" or not report.passed:
        return
    unused = [k for k in KINDS if item.get_closest_marker(k) is not None and k not in _did]
    if unused:
        report.outcome = "failed"
        report.longrepr = (
            f"{item.nodeid} is marked {', '.join(unused)} but never did it: the marker would miscount the README's "
            "tests by kind"
        )


@pytest.hookimpl(trylast=True)
def pytest_runtest_teardown(item: pytest.Item) -> None:
    global _current
    _current = None


@pytest.hookimpl(hookwrapper=True)
def pytest_fixture_setup(fixturedef: pytest.FixtureDef[Any]) -> Generator[None, None, None]:
    global _current_fixture
    previous = _current_fixture
    _current_fixture = _key(fixturedef)
    try:
        yield
    finally:
        _current_fixture = previous


fork.GUARD = lambda kind: _require(kind, "starts a fork")

_rpc_init = reader.Rpc.__init__


def _guarded_rpc_init(self: reader.Rpc, url: str, *a: Any, **k: Any) -> None:
    if url.startswith("https://"):
        _require("live", f"opens {url}")
    _rpc_init(self, url, *a, **k)


reader.Rpc.__init__ = _guarded_rpc_init  # type: ignore[method-assign]

_read_all = venues.read_all


def _guarded_read_all(*a: Any, **k: Any) -> Any:
    _require("live", "reads the exchanges' order books")
    return _read_all(*a, **k)


venues.read_all = _guarded_read_all
