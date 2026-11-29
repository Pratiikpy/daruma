"""``python -m daruma_core.execution [frames dir] [--at MS]``: the premium to the world and every cost of trading it,
for each pool in one recorded frame (the latest, or the last one at or before ``--at``), reproduced from the frame
alone.

The slippage allowance is the mandate Daruma deploys (``deploy.inspect.initial_mandate``), unless ``--slippage`` says
otherwise.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from daruma_core.deploy.inspect import initial_mandate
from daruma_core.evidence.store import frames
from daruma_core.execution.pool import action, pool_costs

EVIDENCE = Path(__file__).resolve().parents[4] / "evidence" / "raw" / "177"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.execution", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    ap.add_argument("frames", nargs="?", type=Path, default=EVIDENCE)
    ap.add_argument("--at", type=int, help="milliseconds since 1970: the last frame at or before it")
    ap.add_argument("--slippage", type=int, default=int(initial_mandate(177)["max_slippage_bps"]))
    a = ap.parse_args(argv)
    recorded = [f for f in frames(a.frames) if "pools" in f and "atMs" in f]
    if a.at is not None:
        recorded = [f for f in recorded if int(f["atMs"]) <= a.at]
    if not recorded:
        raise SystemExit("no recorded frame there")
    frame, history = recorded[-1], recorded[:-1]
    out = []
    for pool in frame["pools"]:
        if "world" not in pool or "missing" in pool:
            continue
        c = pool_costs(frame, str(pool["world"]), history, max_slippage_bps=a.slippage)
        out.append({**c.view(), "action": action(c, None), "maxSlippageBps": a.slippage})
    print(json.dumps(out, indent=2, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
