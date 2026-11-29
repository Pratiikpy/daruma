"""``python -m daruma_core.ledger <command> <record>``: check a record from the files alone. ``<record>`` is the
folder of day files or one downloaded file (``daruma-record.jsonl``, the site's ``/api/record``).

    verify          the hash chain and every signature (``--key`` to require the signer's public key)
    replay          every ruling ruled again from its recorded snapshot and compared byte for byte (PRD W5);
                    ``--since`` and ``--until`` (UTC, ``2026-11-29T10:00:00Z``, ``--until`` itself outside) bound
                    the window, and ``--seq`` replays the one ruling at that entry, as a decision's page names it

Exit 0 when everything holds, 1 when anything does not; the details are printed as JSON. A record with no entries,
or a window with no ruling in it, does not hold: there is nothing that was checked.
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
    ap.add_argument("--seq", type=int, help="the one ruling at this entry of the record")
    a = ap.parse_args(argv)
    if not a.record.exists():
        print(json.dumps({"ok": False, "error": f"there is no record at {a.record}"}, indent=2))
        return 1
    if a.cmd == "verify":
        v = verify_directory(a.record, a.key)
        problems = list(v.problems) + ([] if v.count else ["the record holds no entries"])
        print(json.dumps({"ok": not problems, "count": v.count, "head": v.head, "problems": problems}, indent=2,
                         default=str))  # fmt: skip
        return 0 if not problems else 1
    try:
        r = replay_directory(a.record, a.since, a.until, a.seq)
    except ReplayError as error:
        print(json.dumps({"ok": False, "error": str(error)}, indent=2))
        return 1
    out: dict[str, object] = {"ok": r.ok and r.rulings > 0, "rulings": r.rulings, "reproduced": r.reproduced,
                              "differences": r.differences}  # fmt: skip
    if r.rulings == 0:
        out["error"] = (
            f"entry {a.seq} of the record is not a ruling"
            if a.seq is not None
            else f"no ruling in the record at or after {a.since or 'the start'} and before {a.until}"
        )
    print(json.dumps(out, indent=2))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
