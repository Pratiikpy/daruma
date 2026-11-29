"""``python -m daruma_core.analysis twin``: the governed and ungoverned twin on every recorded frame, written to
``evidence/view/twin.json`` for the proof screen (PRD V6). Atomic: the file is replaced whole.

``--check`` writes nothing: it recomputes the twin from the recorded frames and compares it with the published view,
field by field, and fails naming each difference (the command the proof screen gives its visitors, PRD V12).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

from daruma_core.analysis.twin import SEEDS, data_hash, plain, report
from daruma_core.evidence.store import frames

HERE = Path(__file__).resolve()
EVIDENCE = HERE.parents[4] / "evidence"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.analysis", description=__doc__)
    ap.add_argument("cmd", choices=["twin"])
    ap.add_argument("--evidence", type=Path, default=EVIDENCE)
    ap.add_argument("--seeds", type=int, default=SEEDS)
    ap.add_argument("--check", action="store_true", help="compare with the published view; write nothing")
    a = ap.parse_args(argv)
    raw = a.evidence / "raw" / "177"
    recorded = [f for f in frames(raw) if "pools" in f and "atMs" in f]
    if not recorded:
        print("no recorded frame", file=sys.stderr)
        return 1
    files = [f for f in raw.iterdir() if f.name.endswith((".jsonl.gz", ".jsonl.xz", ".jsonl"))]
    first, last = int(recorded[0]["atMs"]), int(recorded[-1]["atMs"])
    view: dict[str, Any] = {
        "version": 1,
        "chainId": 177,
        "frames": len(recorded),
        "fromMs": first,
        "toMs": last,
        "hours": round((last - first) / 3_600_000, 2),
        "dataSha256": data_hash(files),
        "seeds": a.seeds,
        "generatedMs": int(time.time() * 1000),
        "rows": [plain(r) for r in report(recorded, a.seeds)],
    }
    out = a.evidence / "view" / "twin.json"
    if a.check:
        return check(view, out)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".json.tmp")
    # the same bytes on every machine: the view is committed and checked against the frames
    tmp.write_text(json.dumps(view, indent=1), encoding="utf-8", newline="\n")
    os.replace(tmp, out)
    print(out)
    return 0


def check(view: dict[str, Any], out: Path) -> int:
    """The recomputed view against the published one: every field on either side, ``generatedMs`` aside, must be
    equal."""
    try:
        published: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        print(json.dumps({"ok": False, "error": f"no published view at {out}: {error}"}, indent=1))
        return 1
    differences: list[dict[str, Any]] = [
        {"field": k, "published": published.get(k), "recomputed": view.get(k)}
        for k in sorted(set(view) | set(published))
        if k not in ("generatedMs", "rows") and published.get(k) != view.get(k)
    ]
    mine: list[Any] = view["rows"]
    theirs: list[Any] = published.get("rows", [])
    for i in range(max(len(mine), len(theirs))):
        a = mine[i] if i < len(mine) else None
        b = theirs[i] if i < len(theirs) else None
        if a != b:
            differences.append({"field": f"rows[{i}]", "published": b, "recomputed": a})
    report_ = {
        "ok": not differences,
        "view": str(out),
        "frames": view["frames"],
        "dataSha256": view["dataSha256"],
        "rows": len(mine),
        "differences": differences[:5],
    }
    print(json.dumps(report_, indent=1))
    return 0 if not differences else 1


if __name__ == "__main__":
    raise SystemExit(main())
