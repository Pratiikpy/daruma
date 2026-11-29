"""AR4 end to end on a fork of HSK Chain mainnet: the vault deployed by its own script, ``ArbExecutor`` beside it with
the owner's factory approvals, a gap opened by a real swap on HyperIndex, and one arbitrage pass through the real path
(plan, facts, ruling, record, the kernel's approval, the agent's engine in the gateway process, the chain's event).

The chain is the judge: the ``Arbitraged`` event, the vault's balance and book, the executor holding nothing; then the
record verifies and its arbitrage ruling replays byte for byte. A second pass with the gap gone is refused and recorded.
"""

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

import pytest

from daruma_core.arbitrage.run import ARB_GAS_UNITS, once
from daruma_core.chain.reader import Rpc, call_view
from daruma_core.chain.v2 import VENUES, amount_out, read_pair
from daruma_core.keeper.runner import GatewayClient
from daruma_core.ledger.chain import Ledger, Signer, verify_directory
from daruma_core.ledger.recorder import Recorder
from daruma_core.ledger.replay import replay_directory
from fork import ACCOUNTS, CONTRACTS, POOL, USDT, WHSK, Fork, calldata, start

GATEWAY = Path(__file__).resolve().parents[2] / "gateway"
PORT = 18_650
# Anvil's public test mnemonic: the fork's agent is its account 2, whose key is derived here, never written down
ANVIL_MNEMONIC = "test test test test test test test test test test test junk"
HYPER, WOOF = VENUES[177]
HYPER_PAIR = "0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4"


def _agent_key() -> str:
    out = subprocess.run(
        ["cast", "wallet", "private-key", ANVIL_MNEMONIC, "2"], capture_output=True, text=True, timeout=60, check=True
    )
    return out.stdout.strip()


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
def fork() -> Iterator[Fork]:
    f = start(PORT)
    try:
        yield f
    finally:
        f.stop()


def _deploy_executor(f: Fork) -> str:
    out = subprocess.run(
        ["forge", "create", "src/ArbExecutor.sol:ArbExecutor", "--rpc-url", f"http://127.0.0.1:{PORT}", "--unlocked",
         "--from", ACCOUNTS["owner"], "--broadcast", "--constructor-args", f.vault],
        cwd=CONTRACTS, capture_output=True, text=True, timeout=600, check=False,
    )  # fmt: skip
    for line in (out.stdout + out.stderr).splitlines():
        if "Deployed to:" in line:
            return line.split("Deployed to:")[1].strip()
    raise AssertionError(out.stdout[-2000:] + out.stderr[-2000:])


def _open_gap(f: Fork) -> None:
    """A trader buys WHSK on HyperIndex with 20 USDT: WHSK is dear there and cheap everywhere else."""
    f.rpc.request("anvil_impersonateAccount", [POOL])
    f.rpc.request("anvil_setBalance", [POOL, hex(10**21)])
    f.send(POOL, USDT, calldata("transfer", ("address", "uint256"), (ACCOUNTS["stranger"], 20 * 10**6)))
    pair = read_pair(f.rpc, HYPER, HYPER_PAIR, "latest")
    r_in, r_out = pair.reserves_for(USDT)
    out = amount_out("univ2", 20 * 10**6, r_in, r_out, 30)
    usdt_is_0 = pair.token0.lower() == USDT.lower()
    f.send("stranger", USDT, calldata("transfer", ("address", "uint256"), (HYPER_PAIR, 20 * 10**6)))
    f.send("stranger", HYPER_PAIR, calldata("swap", ("uint256", "uint256", "address", "bytes"),
                                            (0 if usdt_is_0 else out, out if usdt_is_0 else 0, ACCOUNTS["stranger"],
                                             b"")))  # fmt: skip


def _usdt(rpc: Rpc, who: str) -> int:
    (b,) = call_view(rpc, USDT, "balanceOf", ("address",), ("uint256",), (who,), "latest")
    return int(b)


def test_one_arbitrage_runs_the_whole_path_on_a_mainnet_fork(fork: Fork, tmp_path: Path) -> None:
    f = fork
    executor = _deploy_executor(f)
    f.send("owner", executor, calldata("setFactory", ("address", "uint8", "uint16"), (HYPER.factory, 1, 30)))
    f.send("owner", executor, calldata("setFactory", ("address", "uint8", "uint16"), (WOOF.factory, 2, 0)))
    _open_gap(f)

    token, kernel_key = secrets.token_hex(32), secrets.token_hex(32)
    (tmp_path / "agent.env").write_text(f"AGENT_PRIVATE_KEY={_agent_key()}\n", encoding="utf-8")
    (tmp_path / "kernel.env").write_text(f"APPROVAL_KEY={kernel_key}\n", encoding="utf-8")
    port = _free_port()
    env = {**os.environ, "GATEWAY_CHAIN_ID": "177", "GATEWAY_RPC_URL": f"http://127.0.0.1:{PORT}",
           "GATEWAY_PORT": str(port), "GATEWAY_TOKEN": token, "GATEWAY_SOR": "0", "GATEWAY_VAULT": f.vault,
           "GATEWAY_BOOK": f.book, "GATEWAY_ARB": executor, "GATEWAY_AGENT_KEY_FILE": str(tmp_path / "agent.env"),
           "GATEWAY_APPROVAL_KEY_FILE": str(tmp_path / "kernel.env"),
           "GATEWAY_JOURNAL": str(tmp_path / "journal.sqlite")}  # fmt: skip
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
        ledger = Ledger(record, Signer(secrets.token_bytes(32)))
        ledger.genesis(chain_id=177, vault=f.vault, book=f.book, policy_hash="0" * 64)
        client = GatewayClient(f"http://127.0.0.1:{port}", token, prefix="/v1")
        vault_before = _usdt(f.rpc, f.vault)
        head = int(f.rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)

        p = once(f.rpc, 177, f.vault, executor, ACCOUNTS["agent"], Recorder(ledger), bytes.fromhex(kernel_key),
                 client, now=head + 2)  # fmt: skip
        assert p.plan is not None and p.ruling is not None, p.summary()
        assert p.ruling.approved, p.ruling.binding
        assert p.profit is not None and p.profit >= p.plan.gross > 0
        # the chain: the vault holds exactly the profit more, its book agrees, the executor holds nothing
        assert _usdt(f.rpc, f.vault) == vault_before + p.profit
        (book,) = call_view(f.rpc, f.vault, "bookBalance", ("address",), ("uint256",), (USDT,), "latest")
        assert int(book) == _usdt(f.rpc, f.vault)
        assert _usdt(f.rpc, executor) == 0
        # the gas an arbitrage costs, measured here, is what the recorder prices a frame's arbitrage at
        used = int(f.rpc.request("eth_getTransactionReceipt", [p.tx_hash])["gasUsed"], 16)
        assert used <= ARB_GAS_UNITS, used
        (whsk_left,) = call_view(f.rpc, WHSK, "balanceOf", ("address",), ("uint256",), (executor,), "latest")
        assert int(whsk_left) == 0

        # the gap is gone: the next pass is refused for its edge, and the refusal is in the record
        head = int(f.rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
        again = once(f.rpc, 177, f.vault, executor, ACCOUNTS["agent"], Recorder(ledger), bytes.fromhex(kernel_key),
                     client, now=head + 2)  # fmt: skip
        assert again.tx_hash is None
        assert again.plan is None or (again.ruling is not None and not again.ruling.approved)

        assert verify_directory(record).ok
        kinds = [
            json.loads(line)["kind"] for fl in sorted(record.glob("*.jsonl")) for line in fl.read_text().splitlines()
        ]
        for kind in ("arbFacts", "arbRuling", "approval", "arbResult"):
            assert kind in kinds, f"the record holds an {kind}"
        report = replay_directory(record)
        assert report.ok, report.differences
        assert report.rulings == kinds.count("arbRuling") >= 1
    finally:
        gw.terminate()
        log.close()
