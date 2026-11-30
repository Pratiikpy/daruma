"""Every test pytest collects, with what kind it is, as JSON on stdout (F5, PRD Q10).

Read by `scripts/lib/testCount.mts` for the README's count of tests by kind.

    uv run python scripts/list_tests.py          (run from core/)

Each test is reported as collected (a parametrised test counts once per case), with its `fork` and `live` markers,
which the test session enforces (`tests/conftest.py`), and whether Hypothesis drives it.
"""

from __future__ import annotations

import json
import sys
from typing import Any

import pytest
from hypothesis.internal.detection import is_hypothesis_test


class _Lister:
    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def pytest_collection_modifyitems(self, items: list[pytest.Item]) -> None:
        for item in items:
            self.items.append(
                {
                    "id": item.nodeid,
                    "fork": item.get_closest_marker("fork") is not None,
                    "live": item.get_closest_marker("live") is not None,
                    "property": is_hypothesis_test(getattr(item, "obj", None)),
                }
            )


def main() -> int:
    lister = _Lister()
    code = pytest.main(["--collect-only", "-p", "no:terminal"], plugins=[lister])
    if code != 0:
        print(f"pytest could not collect the tests (exit {code})", file=sys.stderr)
        return 1
    print(json.dumps(lister.items))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
