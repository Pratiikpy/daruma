"""``python -m daruma_core.analysis gas --rpc <url> --vault <address> --from-block <n>``: what each decision cost
in gas, read from the book's and the vault's events and their receipts (F9, PRD Q8), priced in the quote token at the
vault's WHSK pool, with the smallest buy the kernel allows at today's gas price (gas may take at most 2% of a buy).

``python -m daruma_core.analysis twin``: the governed and ungoverned twin on every recorded frame, written to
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
    ap.add_argument("cmd", choices=["twin", "gas", "gas-price"])
    ap.add_argument("--rpc", help="gas: an HSK Chain RPC")
    ap.add_argument("--vault", help="gas: the vault whose decisions to read")
    ap.add_argument("--from-block", type=int, help="gas: the vault's first block")
    ap.add_argument("--to-block", type=int, help="gas: the last block read (default: the head)")
    ap.add_argument("--pool", help="gas-price: a WHSK/USDT pool that values the gas")
    ap.add_argument("--block", type=int, help="gas-price: the block whose base fee and pool price are used")
    ap.add_argument("--evidence", type=Path, default=EVIDENCE)
    ap.add_argument("--seeds", type=int, default=SEEDS)
    ap.add_argument("--check", action="store_true", help="compare with the published view; write nothing")
    a = ap.parse_args(argv)
    if a.cmd == "gas":
        return gas(a.rpc, a.vault, a.from_block, a.to_block)
    if a.cmd == "gas-price":
        return gas_price(a.rpc, a.pool, a.block)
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


def gas(rpc_url: str | None, vault: str | None, from_block: int | None, to_block: int | None) -> int:
    """F9: the gas each decision of ``vault`` cost, from the chain, and what a cycle costs at the head's prices."""
    from daruma_core.analysis.gas import read, summary
    from daruma_core.arbitrage.run import gas_in_quote
    from daruma_core.chain.reader import Rpc, call_view
    from daruma_core.kernel.types import Policy

    if rpc_url is None or vault is None or from_block is None:
        print(json.dumps({"ok": False, "error": "gas needs --rpc, --vault and --from-block"}, indent=1))
        return 1
    rpc = Rpc(rpc_url)
    chain_id = int(rpc.request("eth_chainId", []), 16)
    head = to_block if to_block is not None else int(rpc.request("eth_blockNumber", []), 16)
    (book,) = call_view(rpc, vault, "BOOK", (), ("address",), (), head)
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), head)
    out: dict[str, Any] = {"ok": True, "chainId": chain_id, "vault": vault, "book": str(book),
                           **summary(read(rpc, vault, str(book), from_block, head))}  # fmt: skip
    gas_price = int(rpc.request("eth_gasPrice", []), 16)
    share_bps = Policy().gas_share_max_bps
    if out["cycle"] is not None:
        cycle_wei = out["cycle"]["median"] * gas_price
        cycle_quote = gas_in_quote(rpc, chain_id, vault, str(quote), cycle_wei, head)
        out["atHead"] = {"block": head, "gasPriceWei": str(gas_price), "cycleFeeWei": str(cycle_wei),
                         "cycleFeeQuote": str(cycle_quote), "quote": str(quote), "gasShareMaxBps": share_bps,
                         "smallestBuyQuote": str(-(-cycle_quote * 10_000 // share_bps))}  # fmt: skip
    print(json.dumps(out, indent=1))
    return 0


def gas_price(rpc_url: str | None, pool: str | None, block: int | None) -> int:
    """F9: what one decision costs at a block's base fee and a WHSK/USDT pool's price at that block, both of which any
    archive node serves again: as measured (the dearest cycle in ``evidence/gas/fork-133.json``) and as the kernel
    prices it, and the smallest buy the kernel then allows (gas may take at most 2% of a buy)."""
    from daruma_core.arbitrage.run import WHSK, wei_in_quote
    from daruma_core.chain.reader import Rpc, call_view
    from daruma_core.costs import POOL_SWAP_UNITS, decision_gas_units
    from daruma_core.kernel.types import Policy

    if rpc_url is None or pool is None or block is None:
        print(json.dumps({"ok": False, "error": "gas-price needs --rpc, --pool and --block"}, indent=1))
        return 1
    measured = json.loads((EVIDENCE / "gas" / "fork-133.json").read_text(encoding="utf-8"))
    rpc = Rpc(rpc_url)
    chain_id = int(rpc.request("eth_chainId", []), 16)
    b = rpc.request("eth_getBlockByNumber", [hex(block), False])
    base_fee = int(b["baseFeePerGas"], 16)
    (token0,) = call_view(rpc, pool, "token0", (), ("address",), (), block)
    (token1,) = call_view(rpc, pool, "token1", (), ("address",), (), block)
    quote = str(token1 if str(token0).lower() == WHSK[chain_id].lower() else token0)
    (decimals,) = call_view(rpc, quote, "decimals", (), ("uint8",), (), block)
    priced_units = decision_gas_units(POOL_SWAP_UNITS)
    measured_units = int(measured["cycle"]["max"])
    priced_quote = wei_in_quote(rpc, chain_id, pool, priced_units * base_fee, block, quote)
    share = Policy().gas_share_max_bps
    out = {"ok": True, "chainId": chain_id, "block": block, "baseFeeWei": str(base_fee), "pool": pool,
           "quote": quote, "quoteDecimals": int(decimals),
           "measuredUnits": measured_units, "measuredFeeWei": str(measured_units * base_fee),
           "measuredFeeQuote": str(wei_in_quote(rpc, chain_id, pool, measured_units * base_fee, block, quote)),
           "pricedUnits": priced_units, "pricedFeeWei": str(priced_units * base_fee),
           "pricedFeeQuote": str(priced_quote),
           "gasShareMaxBps": share, "smallestBuyQuote": str(-(-priced_quote * 10_000 // share))}  # fmt: skip
    print(json.dumps(out, indent=1))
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
