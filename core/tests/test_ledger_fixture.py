"""The browser verifier's fixture is what the core writes (``scripts/ledger_fixture.py``)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "ledger_fixture.py"


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("ledger_fixture", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["ledger_fixture"] = module
    spec.loader.exec_module(module)
    return module


def test_the_verifier_fixture_is_what_the_core_writes() -> None:
    script = _script()
    out: Path = script.OUT
    for name, text in script.render().items():
        assert (out / name).read_text(encoding="utf-8") == text, f"run scripts/ledger_fixture.py ({name})"
