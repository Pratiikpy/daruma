"""B8's rehearsal on a fork of HSK Chain testnet, with every real piece: the deploy tool with a fresh key, the owner's
steps, the gateway running as its own process with the agent's and the keeper's engines pointed at the fork, and the
spine through the reference, a heartbeat, the commit, the reveal in a later block, the swap the vault runs, the
settlement after the horizon, the events carried into the record and an anchored period. Everything it claims is read
back from the chain, and the record is verified."""

from __future__ import annotations

import json
import os
import secrets
import socket
import subprocess
import time
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from daruma_core.analysis.gas import read, summary
from daruma_core.chain.reader import Rpc, call_view, view
from daruma_core.costs import decision_gas_units
from daruma_core.deploy.__main__ import main as deploy
from daruma_core.deploy.owner import main as owner
from daruma_core.deploy.tool import Manifest
from daruma_core.ledger.chain import verify_directory
from daruma_core.ledger.replay import replay_directory
from daruma_core.spine.__main__ import main as spine
from fork import anvil
from test_deploy import TESTNET_BLOCK, TESTNET_RPC, _cli_args, _fresh_key, _warp_past

PORT = 18_628
GATEWAY = Path(__file__).resolve().parents[2] / "gateway"
EVIDENCE_GAS = Path(__file__).resolve().parents[2] / "evidence" / "gas"
USDT = "0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F"
DECISION = ("(bytes32,bytes32,uint64,uint64,uint8,bool,bool,bool,bool,bool,(address,bool,int24,uint16,uint32,bool),"
            "int24,int24,int24,uint32)")  # fmt: skip


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
def chain() -> Iterator[Rpc]:
    proc, rpc = anvil(PORT, TESTNET_RPC, TESTNET_BLOCK, 133)
    rpc.request("anvil_setBlockTimestampInterval", [2])
    try:
        yield rpc
    finally:
        proc.terminate()


def _env_file(path: Path, **values: str) -> Path:
    path.write_text("".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    return path


@pytest.mark.fork
def test_one_decision_runs_the_whole_path_on_a_testnet_fork(chain: Rpc, tmp_path: Path) -> None:
    url = f"http://127.0.0.1:{PORT}"
    deployer, deployer_key = _fresh_key()
    agent, agent_key = _fresh_key()
    keeper, keeper_key = _fresh_key()
    for who in (deployer, agent, keeper):
        chain.request("anvil_setBalance", [who, hex(10**21)])
    keys = _env_file(tmp_path / "deployer.env", KEY=deployer_key, ADDRESS=deployer)
    manifest = tmp_path / "133.json"
    args = [a.replace("18622", str(PORT)) for a in _cli_args(keys, manifest)]
    args[args.index("--keeper") + 1] = keeper
    assert deploy(args) == 0
    _warp_past(chain, Manifest.load(manifest).data["listing"])
    assert deploy(args) == 0
    m = Manifest.load(manifest).data
    vault, book, feed = m["contracts"]["vault"], m["contracts"]["book"], m["contracts"]["feed"]
    base = ["--manifest", str(manifest), "--key-file", str(keys), "--key-var", "KEY", "--address-var", "ADDRESS",
            "--rpc", url]  # fmt: skip
    assert owner([*base, "appoint", agent, "--days", "30", "--budget", "100"]) == 0
    head = chain.request("eth_getBlockByNumber", ["latest", False])
    _warp_past(chain, f"waiting until {int(head['timestamp'], 16) + 3_600}")
    assert owner([*base, "apply-agent"]) == 0
    # 3 HSK of USDT: the cold start trades 5% of the vault, and on testnet gas must stay within 2% of that (F9)
    assert owner([*base, "fund", "3"]) == 0

    token = secrets.token_hex(32)
    files = {
        "agent": _env_file(tmp_path / "agent.env", AGENT_PRIVATE_KEY=agent_key),
        "keeper": _env_file(tmp_path / "keeper.env", KEEPER_PRIVATE_KEY=keeper_key),
        "kernel": _env_file(tmp_path / "kernel.env", APPROVAL_KEY=secrets.token_hex(32)),
        "keeperApproval": _env_file(tmp_path / "keeper-approval.env", APPROVAL_KEY=secrets.token_hex(32)),
        "token": _env_file(tmp_path / "token.env", GATEWAY_TOKEN=token),
        "seed": _env_file(tmp_path / "seed.env", LEDGER_SEED=secrets.token_hex(32)),
    }
    port = _free_port()
    env = {**os.environ, "GATEWAY_CHAIN_ID": "133", "GATEWAY_RPC_URL": url, "GATEWAY_PORT": str(port),
           "GATEWAY_TOKEN": token, "GATEWAY_SOR": "0", "GATEWAY_VAULT": vault, "GATEWAY_BOOK": book,
           "GATEWAY_FEED": feed, "GATEWAY_AGENT_KEY_FILE": str(files["agent"]),
           "GATEWAY_APPROVAL_KEY_FILE": str(files["kernel"]), "GATEWAY_KEEPER_KEY_FILE": str(files["keeper"]),
           "GATEWAY_KEEPER_APPROVAL_KEY_FILE": str(files["keeperApproval"]),
           "GATEWAY_JOURNAL": str(tmp_path / "journal.sqlite"),
           "GATEWAY_KEEPER_JOURNAL": str(tmp_path / "keeper.sqlite")}  # fmt: skip
    log = (tmp_path / "gateway.log").open("w", encoding="utf-8")
    gw = subprocess.Popen(["node", "--import", "tsx", "src/main.ts"], cwd=GATEWAY, env=env, stdout=log, stderr=log)
    try:
        deadline = time.time() + 180
        while time.time() < deadline:
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/ready",
                                             headers={"authorization": f"Bearer {token}"})  # fmt: skip
                with urllib.request.urlopen(req, timeout=5) as res:
                    if json.loads(res.read()).get("ready"):
                        break
            except OSError:
                pass
            time.sleep(2)
        else:
            raise AssertionError((tmp_path / "gateway.log").read_text(encoding="utf-8")[-3000:])
        record = tmp_path / "record"
        run = ["--manifest", str(manifest), "--rpc", url, "--gateway", f"http://127.0.0.1:{port}", "--token-file",
               str(files["token"]), "--approval-key-file", str(files["kernel"]), "--keeper-approval-key-file",
               str(files["keeperApproval"]), "--ledger-seed-file", str(files["seed"]), "--record", str(record),
               "--edge-bps", "300", "--horizon-s", "600"]  # fmt: skip
        assert spine(run) == 0
        state = json.loads((record / "spine.json").read_text(encoding="utf-8"))
        assert state["step"] == "settle", state
        decision_id = state["decisionId"] if "decisionId" in state else state["decision_id"]
        # the decision was committed in an earlier block than the swap that consumed it
        commit_tx = chain.request("eth_getTransactionReceipt", [_tx_of(port, token, state["intents"]["commit"])])
        swap = chain.request("eth_getTransactionReceipt", [state["swap_tx"]])
        assert swap["status"] == "0x1"
        assert int(commit_tx["blockNumber"], 16) < int(swap["blockNumber"], 16)
        held = view(chain, vault, "positions", "latest", "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6")[0]
        assert int(held) > 0, "the vault holds the asset the swap bought"
        # after the horizon the keeper settles it, and the record closes
        head = chain.request("eth_getBlockByNumber", ["latest", False])
        _warp_past(chain, f"waiting until {int(head['timestamp'], 16) + 660}")
        assert spine(run) == 0
        state = json.loads((record / "spine.json").read_text(encoding="utf-8"))
        assert state["step"] == "done", state
        (d,) = call_view(chain, book, "decision", ("uint256",), (DECISION,), (decision_id,), "latest")
        assert int(d[4]) == 3, "the book shows the decision settled"
        assert verify_directory(record).ok
        kinds = [
            json.loads(line)["kind"] for f in sorted(record.glob("*.jsonl")) for line in f.read_text().splitlines()
        ]
        for kind in ("genesis", "safety", "snapshot", "ruling", "approval", "decision", "intent", "fill", "settlement"):
            assert kind in kinds, f"the record holds a {kind}"
        # PRD W5: every ruling on the real path is reproduced byte for byte from its recorded snapshot
        report = replay_directory(record)
        assert report.ok, report.differences
        assert report.rulings == kinds.count("ruling") >= 2
        # F9: a second decision on the same record, so the gas measured is not only a first decision's (whose
        # storage writes are all fresh)
        (record / "spine.json").unlink()
        assert spine(run) == 0
        head = chain.request("eth_getBlockByNumber", ["latest", False])
        _warp_past(chain, f"waiting until {int(head['timestamp'], 16) + 660}")
        assert spine(run) == 0
        assert json.loads((record / "spine.json").read_text(encoding="utf-8"))["step"] == "done"
        assert verify_directory(record).ok
        _gas_is_covered(chain, m, vault, book, record)
    finally:
        gw.terminate()
        log.close()


def _gas_is_covered(chain: Rpc, manifest: dict[str, Any], vault: str, book: str, record: Path) -> None:
    """F9: each decision's commit, reveal, swap and settle, read back from their receipts, cost no more gas than the
    kernel priced for it. With ``DARUMA_WRITE_GAS_EVIDENCE`` set, the measurement is written to ``evidence/gas``."""
    first = min(int(t["block"]) for t in manifest["transactions"])
    head = int(chain.request("eth_blockNumber", []), 16)
    out = summary(read(chain, vault, book, first, head))
    assert out["settledCycles"] == 2, out
    measured = int(out["cycle"]["max"])
    quotes = [
        json.loads(line)["body"]["facts"]["quote"]
        for f in sorted(record.glob("*.jsonl"))
        for line in f.read_text().splitlines()
        if json.loads(line)["kind"] == "snapshot" and json.loads(line)["body"]["facts"].get("quote")
    ]
    priced = [decision_gas_units(int(q["gas_units"])) for q in quotes]
    assert priced, "a snapshot holds the quote the kernel priced"
    if os.environ.get("DARUMA_WRITE_GAS_EVIDENCE"):
        EVIDENCE_GAS.mkdir(parents=True, exist_ok=True)
        estimates = sorted({int(q["gas_units"]) for q in quotes})
        view = {"source": "tests/test_spine_fork.py: two decisions on the real path, on a fork of HSK Chain testnet",
                "forkOf": TESTNET_RPC, "forkBlock": TESTNET_BLOCK, "chainId": 133,
                "pricedUnits": min(priced), "quoterEstimates": estimates, **out}  # fmt: skip
        (EVIDENCE_GAS / "fork-133.json").write_text(json.dumps(view, indent=1) + "\n", encoding="utf-8", newline="\n")
    assert min(priced) >= measured, f"the kernel priced {min(priced)} units; the cycle used {measured}: {out['steps']}"


def _tx_of(port: int, token: str, intent: str) -> str:
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/intents/{intent}",
                                 headers={"authorization": f"Bearer {token}"})  # fmt: skip
    with urllib.request.urlopen(req, timeout=10) as res:
        body = json.loads(res.read())
    included = body["intent"]["included_attempt_id"]
    return next(str(a["tx_hash"]) for a in body["attempts"] if a["attempt_id"] == included)
