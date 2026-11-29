"""The spread watch as the desk shows it (PRD D1, PRODUCT 4.4): every pool's figures from one recorded frame, the
frame's hash and time, and beside each pool the latest verdict on the hypothesis that would make its gap tradable.

One implementation: the figures are ``pool_costs`` and ``action``, the same as ``python -m daruma_core.execution``, so
anyone holding the named frame reproduces every number. The verdicts come from the signed research record, read only
and verified; a record that does not verify is reported and none of its verdicts is used.

The recorder writes this view after each frame it records (``python -m daruma_core.evidence run``); the app reads the
file. It is written whole and renamed into place, so a reader never sees half of one.
"""

from __future__ import annotations

import json
import os
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from daruma_core.execution.pool import action, pool_costs
from daruma_core.ledger.chain import read_record, verify

VIEW_VERSION = 1


def latest_verdicts(registry: Path) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """The latest verdict for each hypothesis by name, and the record's state. Nothing is used from a record that
    does not verify."""
    if not registry.is_dir():
        return {}, {"verified": False, "why": "no research record"}
    entries, problems = read_record(registry)
    v = verify(entries)
    if problems or not v.ok:
        return {}, {"verified": False, "why": "; ".join([*problems, *v.problems][:3])}
    latest: dict[str, dict[str, Any]] = {}
    for e in entries:
        if e.kind == "verdict":
            latest[str(e.body["name"])] = {"outcome": e.body.get("outcome"), "at": e.at, "seq": e.seq}
    return latest, {"verified": True, "entries": v.count, "head": v.head}


def spread_view(
    frame: dict[str, Any],
    history: Sequence[dict[str, Any]],
    verdicts: dict[str, dict[str, Any]],
    registry_state: dict[str, Any],
    max_slippage_bps: int,
) -> dict[str, Any]:
    """The desk's spread watch for ``frame``: one row per pool the frame could price against the world."""
    rows: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []
    for pool in frame.get("pools", []):
        world = pool.get("world")
        if world is None or "missing" in pool:
            skipped.append({"pool": str(pool.get("pool", "")), "why": str(pool.get("missing", "no world price"))})
            continue
        c = pool_costs(frame, str(world), history, max_slippage_bps=max_slippage_bps)
        verdict = verdicts.get(f"below-world-{str(world).lower()}")
        outcome = None if verdict is None else verdict.get("outcome")
        rows.append(
            {
                **c.view(),
                "action": action(c, None if outcome is None else str(outcome)),
                "maxSlippageBps": max_slippage_bps,
                "hypothesis": None if verdict is None else {"name": f"below-world-{str(world).lower()}", **verdict},
            }
        )
    return {
        "version": VIEW_VERSION,
        "chainId": 177,
        "frame": frame.get("hash"),
        # numbers, whatever form the frame kept them in (the store writes integers as strings)
        "atMs": int(frame["atMs"]),
        "block": int(frame["block"]["number"] if isinstance(frame.get("block"), dict) else frame["block"]),
        "rows": rows,
        "skipped": skipped,
        "registry": registry_state,
        "arb": arb_view(frame.get("arb")),
    }


def arb_view(arb: Any) -> dict[str, Any] | None:
    """The frame's arbitrage as the desk shows it: the best direction and the gas it must clear, as numbers."""
    if not isinstance(arb, dict):
        return None
    best = arb.get("best")
    gas = arb.get("gasQuote")
    return {
        "gasQuote": None if gas is None else int(gas),
        "gasUnits": int(arb["gasUnits"]),
        "directions": len(arb.get("directions", [])),
        "best": None
        if not isinstance(best, dict)
        else {
            "buy": best["buy"],
            "sell": best["sell"],
            "asset": best["asset"],
            "amountIn": int(best["amountIn"]),
            "gross": int(best["gross"]),
        },
        "missing": sorted(arb.get("missing", {})),
    }


def write_view(path: Path, view: dict[str, Any]) -> None:
    """Write the view whole, then rename it into place: a reader sees the old view or the new one, never a part."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(view, default=str, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)
