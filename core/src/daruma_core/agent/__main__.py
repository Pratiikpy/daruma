"""``python -m daruma_core.agent``: the agent's loop, one cycle per new block (MASTER-PLAN X8a).

Takes the spine's options (manifest, gateway, key files, record, the decision's template), plus the spread view it
opens decisions from, the kill switch file, and how many cycles to run (forever by default). Each cycle's outcome is
written to ``agent.json`` in the record's directory. Paper, testnet and mainnet differ only in ``--rpc``.
"""

from __future__ import annotations

import sys
from pathlib import Path

from daruma_core.agent.loop import Agent
from daruma_core.spine.__main__ import assemble, parser

HERE = Path(__file__).resolve()
DEFAULT_VIEW = HERE.parents[4] / "evidence" / "view" / "spread.json"


def main(argv: list[str] | None = None) -> int:
    ap = parser("python -m daruma_core.agent", __doc__)
    ap.add_argument("--spread-view", type=Path, default=DEFAULT_VIEW, help="the recorder's spread view")
    ap.add_argument(
        "--kill-file", type=Path, help="while this file exists nothing is sent (default: STOP beside the record)"
    )
    ap.add_argument("--cycles", type=int, help="stop after this many cycles (default: run until stopped)")
    a = ap.parse_args(argv)
    x = assemble(a)
    agent = Agent(x=x, state_dir=a.record, spread_view=a.spread_view, kill_file=a.kill_file or a.record / "STOP")
    try:
        agent.run(cycles=a.cycles)
    except KeyboardInterrupt:
        print("stopped by the operator", file=sys.stderr)
    finally:
        x.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
