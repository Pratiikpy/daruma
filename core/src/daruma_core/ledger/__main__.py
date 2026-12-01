"""``python -m daruma_core.ledger <command> <record>``: check a record from the files alone. ``<record>`` is the
folder of day files or one downloaded file (``daruma-record.jsonl``, the site's ``/api/record``).

    verify          the hash chain and every signature (``--key`` to require the signer's public key, or ``--rpc`` with
                    ``--vault`` to check it against the anchors the vault's book holds on chain)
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

from daruma_core.chain.reader import Reverted, Rpc, call_view, read_anchors, read_book_state
from daruma_core.ledger.anchors import verify_anchors, verify_binding
from daruma_core.ledger.chain import read_record, verify_directory
from daruma_core.ledger.replay import ReplayError, replay_directory


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.ledger", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    ap.add_argument("cmd", choices=["verify", "replay"])
    ap.add_argument("record", type=Path)
    ap.add_argument("--key", help="the public key the record must be signed with")
    ap.add_argument("--rpc", help="an HSK Chain RPC: check the record against the anchors the vault's book holds")
    ap.add_argument("--vault", help="the vault whose record this must be (with --rpc)")
    ap.add_argument("--from-block", type=int, default=0, help="the vault's first block, where the anchors start")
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
        anchored = None
        if a.rpc is not None and not problems:
            if a.vault is None:
                print(
                    json.dumps({"ok": False, "error": "--rpc needs --vault: the vault whose record this is"}, indent=2)
                )
                return 1
            try:
                anchored = _anchored(a.record, a.rpc, a.vault, a.from_block)
            except (OSError, ValueError, RuntimeError, Reverted) as error:
                # the chain could not be asked: say so, never call the record authenticated or forged on that ground
                problems.append(f"the anchors on chain could not be read from {a.rpc}: {error}")
            else:
                problems += list(anchored)
        verdict = {"ok": not problems, "count": v.count, "head": v.head, "problems": problems,
               # whose record it is: a record forged whole is consistent with itself, so only a pinned key or the
               # anchors the vault's own book holds on chain show it is the agent's (F7 security review, M5)
               "authenticated": not problems and (a.key is not None or anchored is not None),
               "how": ("the anchors on chain" if a.rpc is not None else
                       "the key given" if a.key is not None else
                       "not checked: pass --key, or --rpc with --vault to check the anchors on chain")}  # fmt: skip
        print(json.dumps(verdict, indent=2, default=str))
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


def _anchored(record: Path, rpc_url: str, vault: str, from_block: int) -> tuple[str, ...]:
    """The record against the chain: its genesis names this chain, this vault and the book the vault names, and the
    book's anchors cover it root for root."""
    rpc = Rpc(rpc_url)
    entries, _ = read_record(record)
    chain_id = int(rpc.request("eth_chainId", []), 16)
    book = str(call_view(rpc, vault, "BOOK", (), ("address",), (), "latest")[0])
    head = int(rpc.request("eth_blockNumber", []), 16)
    problems = verify_binding(entries[0], chain_id, vault, book)
    anchored = read_anchors(rpc, book, from_block, head)
    return tuple(problems) + verify_anchors(entries, anchored, read_book_state(rpc, book, head))


if __name__ == "__main__":
    raise SystemExit(main())
