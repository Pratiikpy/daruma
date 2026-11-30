"""``python -m daruma_core.paper``: paper mode, the whole product on a fork of HSK Chain mainnet (PRD Q1).

    start [--root DIR] [--no-app]   fork mainnet, deploy and configure with the live tools, start every service
    status [--root DIR]             what is running, the paper vault and the sync trader's latest drift
    stop [--root DIR]               stop every process start recorded
    restart SERVICE [--root DIR]    one service again, as it was started (the app rebuilt first)
    reset [--root DIR]              stop, clear the run's state, and start fresh at mainnet's latest block
    sync --root DIR                 the sync trader's loop (start runs it)

The run's keys and state live in ``--root`` (default ``~/.daruma-paper``), outside the repository.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import shutil
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.chain.v2 import VENUES
from daruma_core.paper.launch import MAINNET_RPC, Files, LaunchError, restart, start, stop
from daruma_core.paper.sync import Tracked, base_fee, fund, hold_base_fee, sync_once

DEFAULT_ROOT = Path.home() / ".daruma-paper"
SYNC_EVERY_S = 10


def _write(path: Path, doc: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8", newline="\n")
    tmp.replace(path)


def hold_fee_forever(fork_url: str, fee: list[int]) -> None:
    """Mainnet's base fee for every fork block, from the first second on, in its own thread: the agent prices gas
    from the fork, and an empty block lowers the fork's base fee by an eighth."""
    fork = Rpc(fork_url, timeout_s=10)
    while True:
        with contextlib.suppress(Exception):  # the next second tries again; a price sync reports failures
            hold_base_fee(fork, fee[0])
        time.sleep(1)


def sync_loop(root: Path, mainnet: str) -> None:
    f = Files(root)
    state = json.loads(f.state.read_text(encoding="utf-8"))
    fork = Rpc(state["endpoint"], timeout_s=30)
    main = Rpc(mainnet, timeout_s=30)
    # impersonating an account and setting balances are only ever done to a local fork of mainnet
    host = urlparse(state["endpoint"]).hostname
    version = str(fork.request("web3_clientVersion", []))
    if (
        host not in {"127.0.0.1", "localhost"}
        or not version.lower().startswith("anvil")
        or int(fork.request("eth_chainId", []), 16) != 177
    ):
        raise SystemExit(f"the sync trader runs only on a local anvil fork of chain 177, not {state['endpoint']}")
    fee = [base_fee(main)]
    threading.Thread(target=hold_fee_forever, args=(state["endpoint"], fee), daemon=True).start()
    by_name = {v.name: v for v in VENUES[177]}
    t = state["tracked"]
    tracked = Tracked(v3=tuple(t["v3"]), v2=tuple((by_name[name], pair) for name, pair in t["v2"]))
    tokens = {t["quote"]}
    for pool in t["v3"]:
        for side in ("token0", "token1"):
            tokens.add(str(call_view(fork, pool, side, (), ("address",), (), "latest")[0]))
    view = f.evidence / "view" / "paper-sync.json"
    while True:  # the trader's funds before the first sync; a failure is reported and tried again, never fatal
        try:
            fund(fork, sorted(tokens))
            break
        except Exception as error:  # reported in the view the app shows, then tried again
            why = f"funding the sync trader: {type(error).__name__}: {error}"
            _write(view, {"atMs": int(time.time() * 1000), "error": why})
            time.sleep(SYNC_EVERY_S)
    while True:
        started = time.monotonic()
        try:
            fee[0] = base_fee(main)
            _write(view, sync_once(fork, main, tracked))
        except Exception as error:  # a failed sync is recorded and the next one tried
            _write(view, {"atMs": int(time.time() * 1000), "error": f"{type(error).__name__}: {error}"})
        time.sleep(max(0.0, SYNC_EVERY_S - (time.monotonic() - started)))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.paper", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("start", "status", "stop", "reset", "sync", "restart"):
        p = sub.add_parser(name)
        p.add_argument("--root", type=Path, default=DEFAULT_ROOT)
        p.add_argument("--mainnet", default=MAINNET_RPC)
        if name in {"start", "reset"}:
            p.add_argument("--no-app", action="store_true")
        if name == "restart":
            p.add_argument("service", choices=["gateway", "recorder", "sync", "agent", "app"])
    a = ap.parse_args(argv)
    try:
        if a.cmd == "sync":
            sync_loop(a.root, a.mainnet)
        elif a.cmd == "restart":
            print(f"{a.service} restarted as {restart(a.root, a.service)}")
        elif a.cmd == "stop":
            print("stopped: " + (", ".join(stop(a.root)) or "nothing was running"))
        elif a.cmd == "status":
            f = Files(a.root)
            if not f.state.exists():
                print("paper mode is not running")
                return 1
            state = json.loads(f.state.read_text(encoding="utf-8"))
            sync = f.evidence / "view" / "paper-sync.json"
            latest = json.loads(sync.read_text(encoding="utf-8")) if sync.exists() else None
            report = {"endpoint": state["endpoint"], "app": state.get("app"), "contracts": state.get("contracts"),
                      "pids": state["pids"], "sync": latest}  # fmt: skip
            print(json.dumps(report, indent=2))
        else:
            if a.cmd == "reset":
                stop(a.root)
                shutil.rmtree(a.root, ignore_errors=True)
            state = start(a.root, a.mainnet, with_app=not a.no_app)
            print(json.dumps({"endpoint": state["endpoint"], "app": state.get("app"), "contracts": state["contracts"]},
                             indent=2))  # fmt: skip
    except LaunchError as error:
        print(f"paper mode: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
