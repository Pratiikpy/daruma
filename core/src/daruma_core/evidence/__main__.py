"""``python -m daruma_core.evidence``: record a frame of the market every minute, or check what is recorded.

run [--every 60] [--out ../evidence/raw]     record frames until stopped; a failed frame is logged and the next runs;
                                             after each frame the desk's spread watch is written to ../evidence/view
check [--out ../evidence/raw]                read every day back: frames, gaps and anything unreadable
view [--out ../evidence/raw]                 write the spread watch once, from the latest recorded frame
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any

from daruma_core.chain.reader import Rpc
from daruma_core.deploy.inspect import initial_mandate
from daruma_core.evidence import frames
from daruma_core.evidence.store import Store, read_day
from daruma_core.evidence.store import frames as stored_frames
from daruma_core.execution.view import latest_verdicts, spread_view, write_view
from daruma_core.hashing import canonical_json

HERE = Path(__file__).resolve()
DEFAULT_OUT = HERE.parents[4] / "evidence" / "raw"
MAINNET_RPC = "https://mainnet.hsk.xyz"
HISTORY = 30
"""Frames kept for the spread watch's causes: its longest look-back is five minutes of one-minute frames."""


def view_path(out: Path) -> Path:
    return out.parent / "view" / "spread.json"


def write_spread(out: Path, frame: dict[str, Any], history: list[dict[str, Any]]) -> None:
    """The desk's spread watch for ``frame``, with the research record's latest verdicts, written beside the frames."""
    verdicts, state = latest_verdicts(out.parent / "registry" / "record")
    view = spread_view(frame, history, verdicts, state, int(initial_mandate(177)["max_slippage_bps"]))
    write_view(view_path(out), view)


def run(out: Path, every: int, count: int | None, rpc_url: str) -> int:
    rpc = Rpc(rpc_url, timeout_s=30)
    store = Store(out, 177, every)
    recent: deque[dict[str, Any]] = deque(maxlen=HISTORY)
    n = 0
    while count is None or n < count:
        started = time.monotonic()
        try:
            frame = frames.build(rpc, 177)
            store.write(frame)
            print(json.dumps({"frame": frame["block"]["number"], "hash": frame["hash"][:16]}), flush=True)
            # the view reads the frame exactly as it was stored, as anyone reproducing it will
            stored = json.loads(canonical_json(frame))
            try:
                write_spread(out, stored, list(recent))
            except Exception as error:  # the view failing never stops the recording
                print(json.dumps({"view failed": f"{type(error).__name__}: {error}"}), file=sys.stderr, flush=True)
            recent.append(stored)
        except Exception as error:  # a frame that fails is a gap in the series, never the end of the recorder
            print(json.dumps({"failed": f"{type(error).__name__}: {error}"}), file=sys.stderr, flush=True)
        n += 1
        if count is None or n < count:
            time.sleep(max(0.0, every - (time.monotonic() - started)))
    return 0


def check(out: Path) -> int:
    bad = 0
    days = [*(out / "177").glob("*.jsonl.gz"), *(out / "177").glob("*.jsonl.xz")]
    for path in sorted(days, key=lambda p: p.name):
        r = read_day(path)
        frames_n = sum(1 for x in r.records if "atMs" in x)
        gaps = sum(1 for x in r.records if "gap" in x)
        print(f"{path.name}: {frames_n} frames, {gaps} gaps, {r.unreadable} unreadable")
        bad += r.unreadable
    return 1 if bad else 0


def view_once(out: Path) -> int:
    recorded = [f for f in stored_frames(out / "177") if "pools" in f and "atMs" in f]
    if not recorded:
        print("no recorded frame", file=sys.stderr)
        return 1
    write_spread(out, recorded[-1], recorded[-HISTORY - 1 : -1])
    print(view_path(out))
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.evidence", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--every", type=int, default=60)
    r.add_argument("--count", type=int)
    r.add_argument("--out", type=Path, default=DEFAULT_OUT)
    r.add_argument("--rpc", default=MAINNET_RPC)
    c = sub.add_parser("check")
    c.add_argument("--out", type=Path, default=DEFAULT_OUT)
    v = sub.add_parser("view")
    v.add_argument("--out", type=Path, default=DEFAULT_OUT)
    a = ap.parse_args(argv)
    if a.cmd == "run":
        return run(a.out, a.every, a.count, a.rpc)
    if a.cmd == "view":
        return view_once(a.out)
    return check(a.out)


if __name__ == "__main__":
    raise SystemExit(main())
