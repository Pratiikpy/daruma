"""``python -m daruma_core.ledger <command> <record dir>``: check a record from the files alone.

    verify          the hash chain and every signature (``--key`` to require the signer's public key)
    replay          every ruling ruled again from its recorded snapshot and compared byte for byte (PRD W5);
                    ``--since`` and ``--until`` (UTC, ``2026-11-29T10:00:00Z``) bound the window

Exit 0 when everything holds, 1 when anything does not; the details are printed as JSON.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from daruma_core.ledger.chain import verify_directory
from daruma_core.ledger.replay import ReplayError, replay_directory


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.ledger", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    ap.add_argument("cmd", choices=["verify", "replay"])
    ap.add_argument("record", type=Path)
    ap.add_argument("--key", help="the public key the record must be signed with")
    ap.add_argument("--since", default="")
    ap.add_argument("--until", default="~")
    a = ap.parse_args(argv)
    if a.cmd == "verify":
        v = verify_directory(a.record, a.key)
        print(json.dumps({"ok": v.ok, "count": v.count, "problems": v.problems}, indent=2, default=str))
        return 0 if v.ok else 1
    try:
        r = replay_directory(a.record, a.since, a.until)
    except ReplayError as error:
        print(json.dumps({"ok": False, "error": str(error)}, indent=2))
        return 1
    print(json.dumps({"ok": r.ok, "rulings": r.rulings, "reproduced": r.reproduced, "differences": r.differences},
                     indent=2))  # fmt: skip
    return 0 if r.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
