"""The deploy's arbitrage step (AR4, AR5, F1): ``contracts/script/DeployArb.s.sol`` broadcast once, read back from
forge's record and the chain, its code checked against the compiled artifact and its venue approvals read back.

Like the main deploy it saves the nonce before broadcasting, so a run that stops after sending is finished from forge's
record and never sent again.
"""

from __future__ import annotations

import json
from typing import Any

from daruma_core.chain.reader import call_view
from daruma_core.chain.v2 import VENUES
from daruma_core.deploy import artifacts
from daruma_core.deploy.inspect import _code
from daruma_core.deploy.tool import DeployError, Manifest, Settings, broadcast_dir, deployer, forge, rpc_for

KIND = {"univ2": 1, "solidly": 2}
FEE = {"univ2": 30, "solidly": 0}
"""What the script approves each venue with: HyperIndex's fixed fee, WoofSwap's read from its factory."""


def _record(st: Settings) -> dict[str, Any]:
    path = broadcast_dir(st) / "DeployArb.s.sol" / str(st.network.chain_id) / "run-latest.json"
    if not path.exists():
        raise DeployError(f"forge's record of the executor's broadcast is missing ({path})")
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return data


def problems(st: Settings, m: Manifest, executor: str) -> list[str]:
    """Every way the executor on chain differs from the compiled one and the intended wiring."""
    rpc = rpc_for(st)
    art = artifacts.load(st.contracts_dir / "out", "src/ArbExecutor.sol", "ArbExecutor")
    found = artifacts.mismatches(art, _code(rpc, executor), {}, executor)
    (vault,) = call_view(rpc, executor, "VAULT", (), ("address",), (), "latest")
    if str(vault).lower() != m.data["contracts"]["vault"].lower():
        found.append(f"the executor serves {vault}, not the vault {m.data['contracts']['vault']}")
    for venue in VENUES.get(st.network.chain_id, ()):
        kind, fee = call_view(rpc, executor, "factories", ("address",), ("uint8", "uint16"), (venue.factory,), "latest")
        if (int(kind), int(fee)) != (KIND[venue.kind], FEE[venue.kind]):
            found.append(
                f"{venue.name}'s factory is approved as ({kind}, {fee}), not ({KIND[venue.kind]}, {FEE[venue.kind]})"
            )
    return found


def deploy_arb(st: Settings, m: Manifest) -> None:
    """The executor, once, after the pools are listed. Records ``contracts.arb`` and its transactions."""
    if "arb" in m.data["contracts"]:
        return
    rpc = rpc_for(st)
    who = deployer(st)
    if "arbBroadcast" not in m.data:
        m.data["arbBroadcast"] = {"nonce": int(rpc.request("eth_getTransactionCount", [who, "pending"]), 16)}
        m.save(st.manifest_path)
        forge(
            st, ["script", "script/DeployArb.s.sol", "--broadcast", "--slow"], {"VAULT": m.data["contracts"]["vault"]}
        )
    start = int(m.data["arbBroadcast"]["nonce"])
    run = _record(st)
    executor = None
    txs: list[dict[str, Any]] = []
    for i, t in enumerate(run["transactions"]):
        h = t.get("hash")
        tx = rpc.request("eth_getTransactionByHash", [h]) if h else None
        receipt = rpc.request("eth_getTransactionReceipt", [h]) if h else None
        if tx is None or receipt is None or receipt["status"] != "0x1":
            raise DeployError(f"the executor's transaction {h} did not succeed")
        if str(tx["from"]).lower() != who.lower() or int(tx["nonce"], 16) != start + i:
            raise DeployError(f"forge's record holds {h}, which is not this deploy's")
        if t["transactionType"] == "CREATE" and t.get("contractName") == "ArbExecutor":
            executor = t["contractAddress"]
        txs.append({"hash": h, "kind": t["transactionType"], "contract": t.get("contractName"),
                    "function": t.get("function"), "block": int(receipt["blockNumber"], 16)})  # fmt: skip
    if executor is None:
        raise DeployError("forge's record of the executor's broadcast holds no ArbExecutor")
    found = problems(st, m, executor)
    if found:
        raise DeployError("the executor is not what was compiled and wired:\n- " + "\n- ".join(found))
    m.data["contracts"]["arb"] = executor
    m.data["arbTransactions"] = txs
    del m.data["arbBroadcast"]
