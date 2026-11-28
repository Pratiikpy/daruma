"""``python -m daruma_core.deploy.check deployments/133.json [deployments/177.json]``: a deployment against the chain.

For each manifest: every contract and library at its recorded address is the compiled code (links and immutables
aside), the vault, book and feed are wired to each other and to the recorded owner, guardian and keeper, and every
pool the manifest calls listed is listed in the vault. Given both networks, it also checks that they run the same
compiled code. It reads only the manifest, the compiled artifacts and the chain, so a visitor can run it; ``pnpm
claims:check`` does.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.deploy.artifacts import ArtifactError
from daruma_core.deploy.inspect import code_problems
from daruma_core.deploy.tool import NETWORKS

REPO = Path(__file__).resolve().parents[4]
MAX_POOLS = 8
"""``MandateVault.MAX_POOLS``."""


REQUIRED = ("chainId", "network", "contracts", "libraries", "transactions", "deployer", "guardian", "keeper",
            "loosenDelayS", "pools", "compiledHashes")  # fmt: skip


def manifest_problems(rpc: Rpc, data: dict[str, Any], contracts_dir: Path) -> list[str]:
    missing = [k for k in REQUIRED if k not in data]
    if missing:
        return [f"the manifest lacks {', '.join(missing)}"]
    chain = int(rpc.request("eth_chainId", []), 16)
    if chain != int(data["chainId"]):
        return [f"the node is chain {chain}, the manifest is for {data['chainId']}"]
    net = NETWORKS.get(chain)
    if net is None or data["network"] != net.name:
        return [f"the manifest calls chain {chain} {data['network']!r}"]
    try:
        problems, hashes, _ = code_problems(rpc, contracts_dir, data)
    except (ArtifactError, KeyError) as error:
        return [f"the deployment could not be checked: {error!r}"]
    if hashes != data.get("compiledHashes"):
        problems.append("the compiled code differs from the code the manifest was made from")
    if problems:
        return problems  # the vault's own answers mean something only once its code is the compiled vault
    vault = data["contracts"]["vault"]
    (count,) = call_view(rpc, vault, "poolCount", (), ("uint256",), (), "latest")
    if int(count) > MAX_POOLS:
        return [f"the vault reports {count} pools; it can list at most {MAX_POOLS}"]
    listed = {str(call_view(rpc, vault, "poolList", ("uint256",), ("address",), (i,), "latest")[0]).lower()
              for i in range(int(count))}  # fmt: skip
    named = {p.lower(): str(state) for p, state in data["pools"].items()}
    for pool, state in named.items():
        if state == "listed" and pool not in listed:
            problems.append(f"the manifest calls {pool} listed; the vault does not list it")
    for pool in listed - set(named):
        problems.append(f"the vault lists {pool}, which the manifest does not name")
    return problems


def summary(data: dict[str, Any]) -> str:
    states = [str(s) for s in data["pools"].values()]
    queued = sum(1 for s in states if s != "listed")
    tail = f", {queued} not listed yet" if queued else ""
    return (f"chain {data['chainId']}: 3 contracts and {len(data['libraries'])} libraries are the compiled code, "
            f"{states.count('listed')} pools listed{tail}")  # fmt: skip


def same_code(manifests: list[dict[str, Any]]) -> list[str]:
    if len(manifests) < 2:
        return []
    first = manifests[0].get("compiledHashes")
    return [
        f"chain {m['chainId']} runs other compiled code than chain {manifests[0]['chainId']}"
        for m in manifests[1:]
        if m.get("compiledHashes") != first
    ]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.deploy.check", description=__doc__)
    ap.add_argument("manifests", type=Path, nargs="+")
    ap.add_argument("--rpc", action="append", default=[], help="CHAIN=URL, a node other than the public one")
    a = ap.parse_args(argv)
    nodes = {int(k): v for k, v in (x.split("=", 1) for x in a.rpc)}
    loaded = [json.loads(p.read_text(encoding="utf-8")) for p in a.manifests]
    problems: list[str] = []
    for path, data in zip(a.manifests, loaded, strict=True):
        chain = int(data.get("chainId", 0))
        if chain not in NETWORKS:
            problems.append(f"{path.name}: chain {chain} is neither HSK Chain mainnet nor testnet")
            continue
        url = nodes.get(chain) or NETWORKS[chain].rpc
        found = manifest_problems(Rpc(url, timeout_s=60), data, REPO / "contracts")
        problems += [f"{path.name}: {p}" for p in found]
        if not found:
            print(f"{path.name}: {summary(data)}")
    problems += same_code(loaded)
    for p in problems:
        print(p, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
