"""B8's rehearsal, as in ``test_spine_fork.py``, run against a fork that stays up, so the app can be shown the result.

Two stages, each with every real piece (the deploy tool with a fresh key, the owner's steps, the gateway as its own
process, the spine):

    anvil --fork-url https://testnet.hsk.xyz --fork-block-number 36342000 --port 8545 --chain-id 133
    python tests/rehearse_fork.py trade  --rpc http://127.0.0.1:8545 --out <dir>   # committed, revealed, swapped
    python tests/rehearse_fork.py settle --rpc http://127.0.0.1:8545 --out <dir>   # past the horizon, settled

``trade`` prints the new vault, book and feed; the app is then pointed at the fork with ``DARUMA_RPC_URL`` and
``DARUMA_VAULT``. Every key it makes is thrown away with ``<dir>``; nothing it makes holds value or reaches a public
chain. A test helper, not a test: pytest does not collect it.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.deploy.__main__ import main as deploy
from daruma_core.deploy.owner import main as owner
from daruma_core.deploy.tool import Manifest
from daruma_core.ledger.chain import verify_directory
from daruma_core.spine.__main__ import main as spine
from test_deploy import _cli_args, _fresh_key, _warp_past
from test_spine_fork import DECISION, GATEWAY


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _env_file(path: Path, **values: str) -> Path:
    path.write_text("".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    return path


def _gateway(out: Path, url: str, m: dict[str, dict[str, str]]) -> tuple[subprocess.Popen[bytes], int, str]:
    """The gateway as its own process against the fork, with the keys and journals kept in ``out``."""
    token = (out / "token.env").read_text(encoding="utf-8").split("=", 1)[1].strip()
    port = _free_port()
    env = {**os.environ, "GATEWAY_CHAIN_ID": "133", "GATEWAY_RPC_URL": url, "GATEWAY_PORT": str(port),
           "GATEWAY_TOKEN": token, "GATEWAY_SOR": "0", "GATEWAY_VAULT": m["contracts"]["vault"],
           "GATEWAY_BOOK": m["contracts"]["book"], "GATEWAY_FEED": m["contracts"]["feed"],
           "GATEWAY_AGENT_KEY_FILE": str(out / "agent.env"), "GATEWAY_APPROVAL_KEY_FILE": str(out / "kernel.env"),
           "GATEWAY_KEEPER_KEY_FILE": str(out / "keeper.env"),
           "GATEWAY_KEEPER_APPROVAL_KEY_FILE": str(out / "keeper-approval.env"),
           "GATEWAY_JOURNAL": str(out / "journal.sqlite"),
           "GATEWAY_KEEPER_JOURNAL": str(out / "keeper.sqlite")}  # fmt: skip
    log = (out / "gateway.log").open("a", encoding="utf-8")
    gw = subprocess.Popen(["node", "--import", "tsx", "src/main.ts"], cwd=GATEWAY, env=env, stdout=log, stderr=log)
    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/ready",
                                         headers={"authorization": f"Bearer {token}"})  # fmt: skip
            with urllib.request.urlopen(req, timeout=5) as res:
                if json.loads(res.read()).get("ready"):
                    return gw, port, token
        except OSError:
            pass
        time.sleep(2)
    gw.terminate()
    raise SystemExit("the gateway did not become ready: see " + str(out / "gateway.log"))


def _run_args(out: Path, url: str, port: int) -> list[str]:
    return ["--manifest", str(out / "133.json"), "--rpc", url, "--gateway", f"http://127.0.0.1:{port}",
            "--token-file", str(out / "token.env"), "--approval-key-file", str(out / "kernel.env"),
            "--keeper-approval-key-file", str(out / "keeper-approval.env"), "--ledger-seed-file",
            str(out / "seed.env"), "--record", str(out / "record"), "--amount", "3", "--edge-bps", "300",
            "--horizon-s", "600"]  # fmt: skip


def trade(rpc: Rpc, url: str, out: Path) -> None:
    """Deploy a fresh vault, appoint and fund it, and run the spine to its committed, revealed and swapped decision."""
    out.mkdir(parents=True, exist_ok=True)
    rpc.request("anvil_setBlockTimestampInterval", [2])
    deployer, deployer_key = _fresh_key()
    agent, agent_key = _fresh_key()
    keeper, keeper_key = _fresh_key()
    for who in (deployer, agent, keeper):
        rpc.request("anvil_setBalance", [who, hex(10**21)])
    keys = _env_file(out / "deployer.env", KEY=deployer_key, ADDRESS=deployer)
    manifest = out / "133.json"
    port = url.rsplit(":", 1)[1]
    args = [a.replace("18622", port) for a in _cli_args(keys, manifest)]
    args[args.index("--keeper") + 1] = keeper
    assert deploy(args) == 0
    _warp_past(rpc, Manifest.load(manifest).data["listing"])
    assert deploy(args) == 0
    m = Manifest.load(manifest).data
    base = ["--manifest", str(manifest), "--key-file", str(keys), "--key-var", "KEY", "--address-var", "ADDRESS",
            "--rpc", url]  # fmt: skip
    assert owner([*base, "appoint", agent, "--days", "30", "--budget", "100"]) == 0
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    _warp_past(rpc, f"waiting until {int(head['timestamp'], 16) + 3_600}")
    assert owner([*base, "apply-agent"]) == 0
    assert owner([*base, "fund", "1"]) == 0
    _env_file(out / "agent.env", AGENT_PRIVATE_KEY=agent_key)
    _env_file(out / "keeper.env", KEEPER_PRIVATE_KEY=keeper_key)
    _env_file(out / "kernel.env", APPROVAL_KEY=secrets.token_hex(32))
    _env_file(out / "keeper-approval.env", APPROVAL_KEY=secrets.token_hex(32))
    _env_file(out / "token.env", GATEWAY_TOKEN=secrets.token_hex(32))
    _env_file(out / "seed.env", LEDGER_SEED=secrets.token_hex(32))
    gw, gport, _ = _gateway(out, url, m)
    try:
        assert spine(_run_args(out, url, gport)) == 0
    finally:
        gw.terminate()
    state = json.loads((out / "record" / "spine.json").read_text(encoding="utf-8"))
    print(json.dumps({"stage": "trade", "step": state["step"], "vault": m["contracts"]["vault"],
                      "book": m["contracts"]["book"], "feed": m["contracts"]["feed"],
                      "swap": state.get("swap_tx")}))  # fmt: skip


def settle(rpc: Rpc, url: str, out: Path) -> None:
    """Past the decision's horizon, the spine settles it; the book is read back and the record verified."""
    m = Manifest.load(out / "133.json").data
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    _warp_past(rpc, f"waiting until {int(head['timestamp'], 16) + 660}")
    gw, gport, _ = _gateway(out, url, m)
    try:
        # driven as a daemon drives it: the spine resumes from its saved step, so a pass that ends early (a restarted
        # gateway waiting out its predecessor's 15 s key lease, MASTER-PLAN X10) is simply run again
        passes = 0
        for _ in range(6):
            passes += 1
            spine(_run_args(out, url, gport))
            if json.loads((out / "record" / "spine.json").read_text(encoding="utf-8"))["step"] == "done":
                break
            time.sleep(16)
    finally:
        gw.terminate()
    state = json.loads((out / "record" / "spine.json").read_text(encoding="utf-8"))
    decision_id = state["decisionId"] if "decisionId" in state else state["decision_id"]
    (d,) = call_view(rpc, m["contracts"]["book"], "decision", ("uint256",), (DECISION,), (decision_id,), "latest")
    print(json.dumps({"stage": "settle", "step": state["step"], "passes": passes, "decision": decision_id,
                      "status": int(d[4]), "recordVerifies": verify_directory(out / "record").ok}))  # fmt: skip


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("stage", choices=("trade", "settle"))
    p.add_argument("--rpc", required=True, help="a local fork of HSK Chain testnet")
    p.add_argument("--out", required=True, type=Path)
    a = p.parse_args()
    if "127.0.0.1" not in a.rpc and "localhost" not in a.rpc:
        raise SystemExit("this writes to the chain it is given: run it against a local fork only")
    rpc = Rpc(a.rpc, timeout_s=60)
    (trade if a.stage == "trade" else settle)(rpc, a.rpc, a.out)


if __name__ == "__main__":
    main()
