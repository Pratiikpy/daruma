"""The whole stack on a fork, as the spine's and the agent's fork tests both need it: the deploy tool with a fresh key,
the owner's steps (appoint, apply, fund), and the gateway as its own process with the agent's and the keeper's engines
pointed at the fork. Every key is fresh and lives only in the test's directory."""

from __future__ import annotations

import json
import os
import secrets
import socket
import subprocess
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from daruma_core.chain.reader import Rpc
from daruma_core.deploy.__main__ import main as deploy
from daruma_core.deploy.owner import main as owner
from daruma_core.deploy.tool import Manifest
from test_deploy import _cli_args, _fresh_key, _warp_past

GATEWAY = Path(__file__).resolve().parents[2] / "gateway"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def env_file(path: Path, **values: str) -> Path:
    path.write_text("".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    return path


@dataclass
class Stack:
    url: str
    manifest: Path
    data: dict[str, object]
    files: dict[str, Path]
    token: str
    gateway_port: int
    gateway: subprocess.Popen[bytes]
    log: object

    def args(self, record: Path, *extra: str) -> list[str]:
        """The spine's (and the agent's) options for this stack."""
        return ["--manifest", str(self.manifest), "--rpc", self.url, "--gateway", f"http://127.0.0.1:{self.gateway_port}",
                "--token-file", str(self.files["token"]), "--approval-key-file", str(self.files["kernel"]),
                "--keeper-approval-key-file", str(self.files["keeperApproval"]), "--ledger-seed-file",
                str(self.files["seed"]), "--record", str(record), *extra]  # fmt: skip

    def stop(self) -> None:
        self.gateway.terminate()
        self.log.close()  # type: ignore[attr-defined]


def build_testnet_stack(chain: Rpc, port: int, tmp_path: Path, *, fund_usdt: str = "1") -> Stack:
    url = f"http://127.0.0.1:{port}"
    deployer, deployer_key = _fresh_key()
    agent, agent_key = _fresh_key()
    keeper, keeper_key = _fresh_key()
    for who in (deployer, agent, keeper):
        chain.request("anvil_setBalance", [who, hex(10**21)])
    keys = env_file(tmp_path / "deployer.env", KEY=deployer_key, ADDRESS=deployer)
    manifest = tmp_path / "133.json"
    args = [a.replace("18622", str(port)) for a in _cli_args(keys, manifest)]
    args[args.index("--keeper") + 1] = keeper
    assert deploy(args) == 0
    _warp_past(chain, Manifest.load(manifest).data["listing"])
    assert deploy(args) == 0
    base = ["--manifest", str(manifest), "--key-file", str(keys), "--key-var", "KEY", "--address-var", "ADDRESS",
            "--rpc", url]  # fmt: skip
    assert owner([*base, "appoint", agent, "--days", "30", "--budget", "100"]) == 0
    head = chain.request("eth_getBlockByNumber", ["latest", False])
    _warp_past(chain, f"waiting until {int(head['timestamp'], 16) + 3_600}")
    assert owner([*base, "apply-agent"]) == 0
    assert owner([*base, "fund", fund_usdt]) == 0
    m = Manifest.load(manifest).data
    token = secrets.token_hex(32)
    files = {
        "agent": env_file(tmp_path / "agent.env", AGENT_PRIVATE_KEY=agent_key),
        "keeper": env_file(tmp_path / "keeper.env", KEEPER_PRIVATE_KEY=keeper_key),
        "kernel": env_file(tmp_path / "kernel.env", APPROVAL_KEY=secrets.token_hex(32)),
        "keeperApproval": env_file(tmp_path / "keeper-approval.env", APPROVAL_KEY=secrets.token_hex(32)),
        "token": env_file(tmp_path / "token.env", GATEWAY_TOKEN=token),
        "seed": env_file(tmp_path / "seed.env", LEDGER_SEED=secrets.token_hex(32)),
    }
    gport = free_port()
    c = m["contracts"]
    env = {**os.environ, "GATEWAY_CHAIN_ID": "133", "GATEWAY_RPC_URL": url, "GATEWAY_PORT": str(gport),
           "GATEWAY_TOKEN": token, "GATEWAY_SOR": "0", "GATEWAY_VAULT": c["vault"], "GATEWAY_BOOK": c["book"],
           "GATEWAY_FEED": c["feed"], "GATEWAY_AGENT_KEY_FILE": str(files["agent"]),
           "GATEWAY_APPROVAL_KEY_FILE": str(files["kernel"]), "GATEWAY_KEEPER_KEY_FILE": str(files["keeper"]),
           "GATEWAY_KEEPER_APPROVAL_KEY_FILE": str(files["keeperApproval"]),
           "GATEWAY_JOURNAL": str(tmp_path / "journal.sqlite"),
           "GATEWAY_KEEPER_JOURNAL": str(tmp_path / "keeper.sqlite")}  # fmt: skip
    if "arb" in c:
        env["GATEWAY_ARB"] = c["arb"]
    log = (tmp_path / "gateway.log").open("w", encoding="utf-8")
    gw = subprocess.Popen(["node", "--import", "tsx", "src/main.ts"], cwd=GATEWAY, env=env, stdout=log, stderr=log)
    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{gport}/v1/ready",
                                         headers={"authorization": f"Bearer {token}"})  # fmt: skip
            with urllib.request.urlopen(req, timeout=5) as res:
                if json.loads(res.read()).get("ready"):
                    return Stack(url, manifest, m, files, token, gport, gw, log)
        except OSError:
            pass
        time.sleep(2)
    gw.terminate()
    log.close()
    raise AssertionError((tmp_path / "gateway.log").read_text(encoding="utf-8")[-3000:])
