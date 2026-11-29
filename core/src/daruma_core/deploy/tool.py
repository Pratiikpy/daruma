"""Deploy Daruma's contracts end to end and leave a manifest anyone can check against the chain.

The steps, each resumable. Preflight: the chain id, the block time, that the key signs for the address given, and the
deployer's balance against forge's own cost estimate. The broadcast of ``contracts/script/Deploy.s.sol``, signed with a
key passed in forge's environment and never on a command line; the nonce it starts from is saved first, so a run that
stops between the broadcast and the manifest never broadcasts twice. Then every receipt is read back, and the
deployment is checked against the compiled code, its creation transactions and its wiring (``inspect.py``). The
network's pools are listed in turn (``listing.py``), then the arbitrage executor is deployed and its venues approved
(``arb.py``). Last comes source verification on the network's Blockscout, each
contract with its exact constructor arguments, confirmed by the explorer's own API. The manifest is written after
every step.

Forge's own record of the broadcast is kept beside the manifest, apart from the record the test forks write, so a test
run can never overwrite a real deploy's.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from daruma_core.chain.reader import Rpc
from daruma_core.deploy import artifacts
from daruma_core.deploy.inspect import CONTRACTS, HSKSWAP, code_problems
from daruma_core.deploy.listing import list_pools

BLOCK_TIME_S = 2.0
BLOCK_TIME_TOLERANCE = 0.10
BLOCK_SAMPLE = 100
BALANCE_MARGIN = 1.25
"""The deployer must hold forge's cost estimate plus a quarter: gas prices move between the estimate and the send."""
KEY = re.compile(r"^(0x)?[0-9a-fA-F]{64}$")


class DeployError(RuntimeError):
    pass


@dataclass(frozen=True)
class Network:
    chain_id: int
    name: str
    rpc: str
    explorer: str

    @property
    def explorer_api(self) -> str:
        return f"{self.explorer}/api/"


NETWORKS = {
    177: Network(177, "mainnet", "https://mainnet.hsk.xyz", "https://hsk.blockscout.com"),
    133: Network(133, "testnet", "https://testnet.hsk.xyz", "https://testnet-explorer.hskchain.net"),
}


@dataclass
class Settings:
    network: Network
    rpc_url: str
    contracts_dir: Path
    manifest_path: Path
    guardian: str
    keeper: str
    deployer: str
    """The address the key belongs to; preflight proves the key signs for it before anything is sent."""
    loosen_delay: int = 3_600
    mandate_days: int = 30
    key: str | None = field(default=None, repr=False)
    """The deployer's private key, from a key file; passed to forge in its environment only, never printed."""
    sender: str | None = None
    """On a local fork: the unlocked account that broadcasts instead of a key."""
    verify_sources: bool = True
    local: bool = False
    """A local fork: no explorer to verify on, and the block time is measured on the chain's history before the fork."""
    requeue: tuple[str, ...] = ()
    """Pools to queue again after a cancelled queue of them: a guardian's veto, overridden on purpose."""


@dataclass
class Manifest:
    data: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def load(cls, path: Path) -> Manifest:
        if path.exists():
            return cls(json.loads(path.read_text(encoding="utf-8")))
        return cls()

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.data, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")


def rpc_for(st: Settings) -> Rpc:
    return Rpc(st.rpc_url, timeout_s=60)


def broadcast_dir(st: Settings) -> Path:
    # absolute: forge runs in contracts/ and would read a relative path from there
    return st.manifest_path.resolve().parent / f"broadcast-{st.network.chain_id}"


def forge(st: Settings, args: list[str], env: dict[str, str] | None = None) -> str:
    """Forge with the key in its environment only; its output with the key, should it appear, taken out."""
    cmd = ["forge", *args, "--rpc-url", st.rpc_url]
    if args[0] == "script":
        # forge caches what it reads by chain id and block number; a fork shares both with the chain it copies and
        # with other forks, so a cached answer can be another chain's: every read goes to the node
        cmd.append("--no-storage-caching")
    full_env = {k: v for k, v in os.environ.items() if k != "DEPLOYER_KEY"}
    full_env.update(env or {})
    full_env["FOUNDRY_BROADCAST"] = str(broadcast_dir(st))
    if st.sender is not None:
        cmd += ["--unlocked", "--sender", st.sender]
    elif st.key is not None and args[0] == "script":
        # only a script signs: verification and every other forge command never see the key
        full_env["DEPLOYER_KEY"] = st.key if st.key.startswith("0x") else "0x" + st.key
    # forge writes UTF-8 (box-drawing characters in its traces): read it as such, not in the system's code page
    done = subprocess.run(cmd, cwd=st.contracts_dir, capture_output=True, encoding="utf-8", errors="replace",
                          timeout=1_800, env=full_env, check=False)  # fmt: skip
    out = (done.stdout or "") + (done.stderr or "")
    out = redact(out, st.key)
    if done.returncode != 0:
        raise DeployError(f"forge {' '.join(args[:2])} failed:\n{out[-3000:]}")
    return out


def redact(text: str, key: str | None) -> str:
    """``text`` with the key taken out in every form forge could print it: hex in either case, or a decimal number."""
    if not key or not KEY.match(key):
        return text
    raw = key.removeprefix("0x")
    text = re.sub(re.escape(raw), "<key>", text, flags=re.IGNORECASE)
    return text.replace(str(int(raw, 16)), "<key>")


def _deploy_env(st: Settings) -> dict[str, str]:
    # the tool lists every pool itself, after the deployed code has been checked
    return {"GUARDIAN": st.guardian, "KEEPER": st.keeper, "LOOSEN_DELAY": str(st.loosen_delay),
            "MANDATE_DAYS": str(st.mandate_days), "QUEUE_FIRST": "false"}  # fmt: skip


def deployer(st: Settings) -> str:
    return st.sender if st.sender is not None else st.deployer


def block_time(rpc: Rpc, end: int, n: int = BLOCK_SAMPLE) -> float:
    """The mean seconds per block over the ``n`` blocks ending at ``end``."""
    first = rpc.request("eth_getBlockByNumber", [hex(end - n), False])
    last = rpc.request("eth_getBlockByNumber", [hex(end), False])
    return (int(last["timestamp"], 16) - int(first["timestamp"], 16)) / n


def _history_end(rpc: Rpc, local: bool) -> int:
    head = int(rpc.request("eth_blockNumber", []), 16)
    if not local:
        return head
    info = rpc.request("anvil_nodeInfo", [])
    return int(info["forkConfig"]["forkBlockNumber"])


def _table(out: str) -> tuple[dict[str, str], list[str]]:
    named = {k: v.lower() for k, v in re.findall(r"^\s*(router|factory|usdt) (0x[0-9a-fA-F]{40})", out, re.MULTILINE)}
    return named, re.findall(r"^\s*table (0x[0-9a-fA-F]{40})", out, re.MULTILINE)


def preflight(st: Settings, m: Manifest) -> None:
    rpc = rpc_for(st)
    chain = int(rpc.request("eth_chainId", []), 16)
    if chain != st.network.chain_id:
        raise DeployError(f"the node at {st.rpc_url} is chain {chain}, not {st.network.name} ({st.network.chain_id})")
    end = _history_end(rpc, st.local)
    bt = block_time(rpc, end)
    if abs(bt - BLOCK_TIME_S) > BLOCK_TIME_S * BLOCK_TIME_TOLERANCE:
        raise DeployError(f"blocks are {bt:.2f} s apart over the last {BLOCK_SAMPLE}; Daruma's timings assume 2.0 s")
    if st.sender is None:
        if st.key is None or not KEY.match(st.key):
            raise DeployError("the key is not 64 hex characters (quotes, spaces or a missing value?)")
        signer = re.search(r"signer (0x[0-9a-fA-F]{40})", forge(st, ["script", "script/Whoami.s.sol"]))
        if signer is None or signer.group(1).lower() != st.deployer.lower():
            raise DeployError(f"the key signs for {signer.group(1) if signer else 'nothing'}, not {st.deployer}")
    who = deployer(st)
    out = forge(st, ["script", "script/Deploy.s.sol"], _deploy_env(st))
    named, _ = _table(out)
    if named != HSKSWAP[chain]:
        raise DeployError(f"the deploy script names {named}; the independent table says {HSKSWAP[chain]}")
    est = re.search(r"Estimated amount required:\s*([0-9.]+)\s*(ETH|HSK)\b", out)
    if est is None:
        raise DeployError(f"forge gave no cost estimate in ETH:\n{out[-1500:]}")
    need = int(float(est.group(1)) * 10**18 * BALANCE_MARGIN)
    bal = int(rpc.request("eth_getBalance", [who, "latest"]), 16)
    if bal < need:
        raise DeployError(f"the deployer {who} holds {bal / 1e18:.4f} HSK; the deploy needs {need / 1e18:.4f}")
    m.data["preflight"] = {"chainId": chain, "blockTimeS": round(bt, 3), "blocksSampled": BLOCK_SAMPLE,
                           "sampledTo": end, "deployer": who, "balanceWei": str(bal),
                           "estimateWei": str(int(float(est.group(1)) * 10**18))}  # fmt: skip


def _record(st: Settings) -> dict[str, Any]:
    path = broadcast_dir(st) / "Deploy.s.sol" / str(st.network.chain_id) / "run-latest.json"
    if not path.exists():
        raise DeployError(f"forge's record of the broadcast is missing ({path})")
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return data


def _read_broadcast(st: Settings, m: Manifest, out: str | None) -> None:
    """The deployment from forge's record, each transaction confirmed on chain, signed by the deployer from the
    nonce saved before the broadcast."""
    run = _record(st)
    rpc = rpc_for(st)
    start = int(m.data["broadcast"]["nonce"])
    who = deployer(st).lower()
    libraries = {f"{s}:{n}": a for s, n, a in (e.rsplit(":", 2) for e in run.get("libraries", []))}
    names = {name: key for key, (_, name) in CONTRACTS.items()}
    contracts: dict[str, str] = {}
    txs: list[dict[str, Any]] = []
    for i, t in enumerate(run["transactions"]):
        h = t.get("hash")
        if not h:
            raise DeployError(f"forge's record holds an unsent {t.get('contractName')} {t.get('function')}")
        tx = rpc.request("eth_getTransactionByHash", [h])
        receipt = rpc.request("eth_getTransactionReceipt", [h])
        if tx is None or receipt is None or receipt["status"] != "0x1":
            raise DeployError(f"transaction {h} ({t.get('contractName')} {t.get('function')}) did not succeed")
        if str(tx["from"]).lower() != who or int(tx["nonce"], 16) != start + i:
            raise DeployError(f"forge's record holds {h}, which is not this deploy's: its sender or nonce differs")
        if t["transactionType"] == "CREATE" and t.get("contractName") in names:
            contracts[names[t["contractName"]]] = t["contractAddress"]
        txs.append({"hash": h, "kind": t["transactionType"], "contract": t.get("contractName"),
                    "function": t.get("function"), "block": int(receipt["blockNumber"], 16)})  # fmt: skip
    if set(contracts) != set(CONTRACTS) or len(libraries) != 5:
        raise DeployError("forge's record does not hold the three contracts and five libraries")
    table = _table(out)[1] if out else list(m.data["broadcast"].get("table", []))
    m.data.update({"network": st.network.name, "chainId": st.network.chain_id, "contracts": contracts,
                   "libraries": libraries, "transactions": txs, "pools": {p: "in the table" for p in table},
                   "commit": run.get("commit"), "deployer": deployer(st), "guardian": st.guardian,
                   "keeper": st.keeper, "loosenDelayS": st.loosen_delay,
                   "mandateDays": int(m.data["broadcast"].get("mandateDays", st.mandate_days))})  # fmt: skip


def deploy(st: Settings, m: Manifest) -> None:
    if "contracts" in m.data:
        return  # deployed already: never twice
    rpc = rpc_for(st)
    if "broadcast" in m.data:
        sent = int(rpc.request("eth_getTransactionCount", [deployer(st), "pending"]), 16) - int(
            m.data["broadcast"]["nonce"]
        )
        if sent == 0:
            del m.data["broadcast"]  # the broadcast failed before sending anything: it is safe to send it again
        else:
            # a run that stopped after sending: finish what forge started, never send it again from the beginning
            if sent < len(_record(st).get("transactions", [])):
                forge(st, ["script", "script/Deploy.s.sol", "--broadcast", "--resume", "--slow"], _deploy_env(st))
            _read_broadcast(st, m, None)
            return
    nonce = int(rpc.request("eth_getTransactionCount", [deployer(st), "pending"]), 16)
    _, table = _table(forge(st, ["script", "script/Deploy.s.sol"], _deploy_env(st)))
    m.data["broadcast"] = {
        "nonce": nonce,
        "startedAt": int(time.time()),
        "table": table,
        "mandateDays": st.mandate_days,
    }
    m.save(st.manifest_path)
    out = forge(st, ["script", "script/Deploy.s.sol", "--broadcast", "--slow"], _deploy_env(st))
    _read_broadcast(st, m, out)


def check_code(st: Settings, m: Manifest) -> None:
    """The deployment against the compiled code, its creation transactions and its wiring."""
    problems, hashes, compiler = code_problems(rpc_for(st), st.contracts_dir, m.data)
    if problems:
        raise DeployError("the deployed code or wiring is not what was compiled:\n- " + "\n- ".join(problems))
    art = artifacts.load(st.contracts_dir / "out", *CONTRACTS["vault"])
    m.data["compiler"] = {"version": compiler, **art.settings}
    m.data["compiledHashes"] = hashes
    m.data["codeChecked"] = True


def explorer_verified(net: Network, address: str) -> bool:
    req = urllib.request.Request(f"{net.explorer}/api/v2/smart-contracts/{address}",
                                 headers={"user-agent": "daruma-deploy/0.1", "accept": "application/json"})  # fmt: skip
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            data = json.loads(res.read())
    except (OSError, ValueError):
        return False
    return bool(data.get("is_verified")) or bool(data.get("is_fully_verified"))


def _ctor_args(st: Settings, m: Manifest, name: str, source: str) -> str:
    """The constructor arguments the creation transaction carried, read back from the chain."""
    art = artifacts.load(st.contracts_dir / "out", source, name)
    t = next(x for x in m.data["transactions"] if x["contract"] == name and x["kind"] == "CREATE")
    tx = rpc_for(st).request("eth_getTransactionByHash", [t["hash"]])
    _, args = artifacts.creation_args(art, bytes.fromhex(str(tx["input"])[2:]), m.data["libraries"])
    return "0x" + args.hex()


SOURCIFY = "https://sourcify.dev/server"


def sourcify_verified(chain: int, address: str) -> bool:
    """Whether Sourcify holds a full match for ``address`` (its creation and runtime code both match)."""
    req = urllib.request.Request(f"{SOURCIFY}/v2/contract/{chain}/{address}",
                                 headers={"user-agent": "daruma-deploy/0.1", "accept": "application/json"})  # fmt: skip
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            data = json.loads(res.read())
    except (OSError, ValueError):
        return False
    return data.get("match") in {"match", "exact_match"} and data.get("runtimeMatch") in {"match", "exact_match"}


def verify_sources(st: Settings, m: Manifest) -> None:
    """Each contract and library on the network's Blockscout, confirmed by the explorer's API. The testnet explorer's
    gateway refuses an upload over about 64 KB (HTTP 413; the vault's sources are 289 KB, measured 2026-11-28), so a
    contract it refuses is verified on Sourcify instead, which supports both HSK Chain networks, and confirmed by
    Sourcify's API as a full match."""
    if not st.verify_sources or st.local:
        m.data["sources"] = {"state": "not verified: a local fork has no explorer" if st.local else "skipped"}
        return
    chain = st.network.chain_id
    libs: dict[str, str] = m.data["libraries"]
    targets = [(m.data["contracts"][k], f"{src}:{name}", src, name) for k, (src, name) in CONTRACTS.items()]
    targets += [(addr, lib, lib.rsplit(":", 1)[0], lib.rsplit(":", 1)[1]) for lib, addr in libs.items()]
    lib_args = [x for lib, addr in libs.items() for x in ("--libraries", f"{lib}:{addr}")]
    contract_names = {n for _, n in CONTRACTS.values()}
    result: dict[str, str] = dict(m.data.get("sources", {}).get("links", {}))
    for addr, ident, source, name in targets:
        if explorer_verified(st.network, addr):
            result[ident] = f"{st.network.explorer}/address/{addr}?tab=contract"
            continue
        if sourcify_verified(chain, addr):
            result[ident] = f"https://repo.sourcify.dev/{chain}/{addr}"
            continue
        ctor = ["--constructor-args", _ctor_args(st, m, name, source)] if name in contract_names else []
        try:
            forge(st, ["verify-contract", addr, ident, "--verifier", "blockscout", "--verifier-url",
                       st.network.explorer_api, "--watch", *ctor, *lib_args])  # fmt: skip
        except DeployError as error:
            if "413" not in str(error):
                raise
            forge(st, ["verify-contract", addr, ident, "--chain-id", str(chain), "--verifier", "sourcify", "--watch",
                       *lib_args])  # fmt: skip
        for _ in range(30):
            if explorer_verified(st.network, addr):
                result[ident] = f"{st.network.explorer}/address/{addr}?tab=contract"
                break
            if sourcify_verified(chain, addr):
                result[ident] = f"https://repo.sourcify.dev/{chain}/{addr}"
                break
            time.sleep(10)
        else:
            raise DeployError(f"{ident} at {addr} is shown verified neither on {st.network.explorer} nor on Sourcify")
        m.data["sources"] = {"state": "verifying", "links": result}
        m.save(st.manifest_path)
    m.data["sources"] = {"state": "verified", "links": result}


def run(st: Settings) -> str:
    """Every step not yet done, the manifest saved after each; the state the run ended in."""
    m = Manifest.load(st.manifest_path)
    if "contracts" not in m.data and "broadcast" not in m.data:
        preflight(st, m)
        m.save(st.manifest_path)
    deploy(st, m)
    m.save(st.manifest_path)
    if not m.data.get("codeChecked"):
        check_code(st, m)
        m.save(st.manifest_path)
    state = list_pools(st, m)
    m.data["listing"] = state
    m.save(st.manifest_path)
    if state == "listed":
        from daruma_core.deploy.arb import deploy_arb  # the step reads this module's helpers

        deploy_arb(st, m)
        m.save(st.manifest_path)
    if state == "listed" and m.data.get("sources", {}).get("state") != "verified":
        verify_sources(st, m)
        m.save(st.manifest_path)
    return state
