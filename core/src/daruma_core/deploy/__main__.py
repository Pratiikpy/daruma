"""``python -m daruma_core.deploy``: deploy to HSK Chain testnet or mainnet, or resume a deploy already started.

The deployer's key is read from a key file (``NAME=value`` lines, as ``hak/.secrets/testnet-deployer.env`` holds it)
and handed to forge in its environment; it never appears on a command line or in the manifest. Run again to resume:
each step reads the chain to see what is already done. ``--follow`` waits out the loosening delays in this process.
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

from daruma_core.deploy.tool import NETWORKS, DeployError, Settings, run

HERE = Path(__file__).resolve()
REPO = HERE.parents[4]


def _key_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip("'\"")  # a value written in quotes is the value inside them
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.deploy", description=__doc__)
    ap.add_argument("network", choices=["testnet", "mainnet"])
    ap.add_argument("--key-file", type=Path, required=True)
    ap.add_argument("--key-var", required=True, help="the key file's name for the private key")
    ap.add_argument("--address-var", required=True, help="the key file's name for the deployer's address")
    ap.add_argument("--guardian", required=True)
    ap.add_argument("--keeper", required=True)
    ap.add_argument("--loosen-delay", type=int, default=3_600)
    ap.add_argument("--mandate-days", type=int, default=30)
    ap.add_argument("--rpc", help="a node other than the network's public one")
    ap.add_argument("--manifest", type=Path, help="default: deployments/<chain id>.json in the repository")
    ap.add_argument("--follow", action="store_true", help="wait out each loosening delay instead of exiting")
    ap.add_argument("--requeue", action="append", default=[], help="queue this pool again after a cancelled queue")
    ap.add_argument("--local", action="store_true", help="the node is a local fork of the network (Anvil)")
    a = ap.parse_args(argv)
    net = next(n for n in NETWORKS.values() if n.name == a.network)
    keys = _key_file(a.key_file)
    if a.key_var not in keys or a.address_var not in keys:
        print(f"{a.key_file} does not hold {a.key_var} and {a.address_var}", file=sys.stderr)
        return 2
    st = Settings(
        network=net, rpc_url=a.rpc or net.rpc, contracts_dir=REPO / "contracts",
        manifest_path=a.manifest or REPO / "deployments" / f"{net.chain_id}.json", guardian=a.guardian,
        keeper=a.keeper, deployer=keys[a.address_var], loosen_delay=a.loosen_delay, mandate_days=a.mandate_days,
        key=keys[a.key_var], requeue=tuple(a.requeue), local=a.local,
    )  # fmt: skip
    try:
        while True:
            state = run(st)
            print(f"{net.name}: {state} (manifest {st.manifest_path})")
            if not (state == "listed" or state.startswith("waiting")):
                return 1  # cancelled or blocked: a person decides what happens next
            if state == "listed" or not a.follow:
                return 0
            until = int(state.rsplit(" ", 1)[1])
            time.sleep(max(5, until - int(time.time()) + 5))
    except DeployError as error:
        print(f"{net.name}: stopped: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
