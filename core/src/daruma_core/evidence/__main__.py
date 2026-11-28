"""``python -m daruma_core.evidence``: record a frame of the market every minute, or check what is recorded.

run [--every 60] [--out ../evidence/raw]     record frames until stopped; a failed frame is logged and the next runs
check [--out ../evidence/raw]                read every day back: frames, gaps and anything unreadable
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from daruma_core.chain.reader import Rpc
from daruma_core.evidence import frames
from daruma_core.evidence.store import Store, read_day

HERE = Path(__file__).resolve()
DEFAULT_OUT = HERE.parents[4] / "evidence" / "raw"
MAINNET_RPC = "https://mainnet.hsk.xyz"


def run(out: Path, every: int, count: int | None, rpc_url: str) -> int:
    rpc = Rpc(rpc_url, timeout_s=30)
    store = Store(out, 177, every)
    n = 0
    while count is None or n < count:
        started = time.monotonic()
        try:
            frame = frames.build(rpc, 177)
            store.write(frame)
            print(json.dumps({"frame": frame["block"]["number"], "hash": frame["hash"][:16]}), flush=True)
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
    a = ap.parse_args(argv)
    if a.cmd == "run":
        return run(a.out, a.every, a.count, a.rpc)
    return check(a.out)


if __name__ == "__main__":
    raise SystemExit(main())
