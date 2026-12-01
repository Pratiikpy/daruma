"""A local fork of HSK Chain mainnet with Daruma's contracts deployed by their own script, for the core's chain tests.

The same chain the gateway's engine tests run on (``gateway/test/engine/harness.ts``): Anvil forks mainnet at a fixed
block, ``contracts/script/Deploy.s.sol`` deploys the feed, the book and the vault, and the owner funds the vault with
200 USDT, lists the pool and appoints the agent. Anvil's development accounts are unlocked, so each party sends its
own transactions with ``eth_sendTransaction``; their keys have no value anywhere.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from eth_abi.abi import encode

from daruma_core.chain.reader import ChainError, Reverted, Rpc, selector
from daruma_core.paper.launch import LaunchError, anvil_binary

MAINNET_RPC = "https://mainnet.hsk.xyz"
FORK_BLOCK = 30_751_000
PACING = ("--compute-units-per-second", "150", "--retries", "8", "--fork-retry-backoff", "2000")
CONTRACTS = Path(__file__).resolve().parents[2] / "contracts"
POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
USDT = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"
WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"
ACCOUNTS = {
    "owner": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    "guardian": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    "agent": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    "keeper": "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    "stranger": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
}


class ForkError(RuntimeError):
    pass


def calldata(name: str, args: tuple[str, ...], values: tuple[Any, ...]) -> str:
    return "0x" + (selector(name, args) + encode(list(args), list(values))).hex()


@dataclass
class Fork:
    proc: subprocess.Popen[bytes]
    rpc: Rpc
    vault: str
    book: str
    feed: str
    gas_ratios: list[float] = field(default_factory=list)
    """Gas used over the estimate, for every transaction sent: what the engine's 25% headroom must cover."""

    def stop(self) -> None:
        self.proc.terminate()
        self.proc.wait(timeout=30)

    def send(self, who: str, to: str, data: str) -> dict[str, Any]:
        """Send as one of the development accounts and require success."""
        frm = ACCOUNTS.get(who, who)
        # the gas limit the transaction engine sets: the estimate with 25% headroom (gateway/src/engine/fees.ts).
        # Anvil alone sends with the bare estimate, and a pool's `observe` can cost more a second later than when it
        # was estimated (its binary search depends on the target time), which ran reveals out of gas
        try:
            estimate = int(self.rpc.request("eth_estimateGas", [{"from": frm, "to": to, "data": data}]), 16)
        except Reverted as r:
            raise ForkError(f"transaction from {who} to {to} with {data[:10]} reverted: {r.data}") from r
        limit = (estimate * 125 + 99) // 100
        tx = self.rpc.request("eth_sendTransaction", [{"from": frm, "to": to, "data": data, "gas": hex(limit)}])
        receipt: dict[str, Any] | None = None
        for _ in range(100):
            receipt = self.rpc.request("eth_getTransactionReceipt", [tx])
            if receipt is not None:
                break
            time.sleep(0.1)
        if receipt is not None:
            self.gas_ratios.append(int(receipt["gasUsed"], 16) / estimate)
        if receipt is None or receipt.get("status") != "0x1":
            why = "no receipt"
            if receipt is not None:
                try:
                    before = hex(int(receipt["blockNumber"], 16) - 1)
                    self.rpc.request("eth_call", [{"from": frm, "to": to, "data": data}, before])
                    trace = self.rpc.request("debug_traceTransaction", [tx, {"tracer": "callTracer"}])
                    why = f"failed in its block: {trace.get('error')} {trace.get('output')} {trace.get('revertReason')}"
                except Exception as error:  # the revert data is what is wanted here
                    why = f"reverted: {error!r}"
            raise ForkError(f"transaction {tx} from {who} to {to} with {data[:10]} failed: {why}")
        return receipt

    def warp(self, seconds: int) -> None:
        self.rpc.request("evm_increaseTime", [seconds])
        self.rpc.request("evm_mine", [])

    def head(self) -> tuple[int, int]:
        block = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        return int(block["number"], 16), int(block["timestamp"], 16)

    def refresh_reference(self) -> None:
        """The keeper writes the pool's spot tick as the world price."""
        number, _ = self.head()
        raw = self.rpc.call(POOL, selector("slot0", ()), number)
        tick = int.from_bytes(raw[32:64], "big", signed=True)
        self.send("keeper", self.feed, calldata("update", ("address", "int24"), (POOL, tick)))


GUARD: Callable[[str], None] | None = None
"""Set by the test session (`conftest.py`): told before every fork starts, so a test that forks must say so."""


def anvil(
    port: int, rpc_url: str = MAINNET_RPC, block: int = FORK_BLOCK, chain_id: int = 177
) -> tuple[subprocess.Popen[bytes], Rpc]:
    """A bare Anvil fork with the development accounts funded: nothing deployed."""
    if GUARD is not None:
        GUARD("fork")
    if shutil.which("forge") is None:
        raise ForkError("forge is not installed: the fork tests need Foundry")
    # the same node check as paper mode: an anvil older than 1.10.1 can deadlock in fork mode when fork reads and
    # eth_getLogs run together (foundry-rs/foundry#17596), which the gateway's pool scan does; seen 2026-12-01
    try:
        exe = anvil_binary()
    except LaunchError as error:
        raise ForkError(str(error)) from error
    proc = subprocess.Popen(
        # the public node bans an address that asks too fast (Cloudflare error 1015 seen 2026-11-28 during a full CI
        # run): each fork paces its reads and backs off on a refusal instead of failing
        [exe, "--fork-url", rpc_url, "--fork-block-number", str(block), "--port", str(port), "--chain-id",
         str(chain_id), "--silent", *PACING],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )  # fmt: skip
    rpc = Rpc(f"http://127.0.0.1:{port}", timeout_s=60)
    for _ in range(120):
        try:
            rpc.request("eth_chainId", [])
            break
        except (OSError, ChainError):  # not listening yet
            time.sleep(0.5)
    else:
        proc.terminate()
        raise ForkError("anvil did not start")
    for addr in ACCOUNTS.values():
        rpc.request("anvil_setBalance", [addr, hex(10**21)])
    return proc, rpc


def start(port: int) -> Fork:
    proc, rpc = anvil(port)
    url = f"http://127.0.0.1:{port}"
    env = {"GUARDIAN": ACCOUNTS["guardian"], "KEEPER": ACCOUNTS["keeper"], "LOOSEN_DELAY": "3600"}
    deployed = subprocess.run(
        # Anvil's accounts are unlocked: the owner broadcasts without its key ever being written down
        [
            "forge",
            "script",
            "script/Deploy.s.sol",
            "--rpc-url",
            url,
            "--broadcast",
            "--unlocked",
            "--sender",
            ACCOUNTS["owner"],
        ],
        cwd=CONTRACTS,
        capture_output=True,
        text=True,
        timeout=900,
        env={**os.environ, **env},
        check=False,
    )
    out = deployed.stdout + deployed.stderr

    def grab(name: str) -> str:
        m = re.search(rf"^\s*{name} (0x[0-9a-fA-F]{{40}})", out, re.MULTILINE)
        if m is None:
            proc.terminate()
            raise ForkError(f"the deploy did not report {name}:\n{out[-2000:]}")
        return m.group(1)

    fork = Fork(proc, rpc, grab("vault"), grab("book"), grab("feed"))
    _set_up(fork)
    return fork


def _set_up(f: Fork) -> None:
    """Fund the vault with 200 USDT, appoint the agent, apply the pool and the agent, write the world price."""
    f.rpc.request("anvil_impersonateAccount", [POOL])
    f.rpc.request("anvil_setBalance", [POOL, hex(10**20)])
    f.send(POOL, USDT, calldata("transfer", ("address", "uint256"), (ACCOUNTS["owner"], 1_000 * 10**6)))
    f.rpc.request("anvil_stopImpersonatingAccount", [POOL])
    f.send("owner", USDT, calldata("approve", ("address", "uint256"), (f.vault, 200 * 10**6)))
    f.send("owner", f.vault, calldata("deposit", ("address", "uint256"), (USDT, 200 * 10**6)))
    _, now = f.head()
    f.send(
        "owner",
        f.vault,
        calldata("queueAgent", ("address", "uint64", "uint128"), (ACCOUNTS["agent"], now + 30 * 86_400, 1_000 * 10**6)),
    )
    f.warp(3_601)
    f.send("stranger", f.vault, calldata("applyPool", (), ()))
    f.send("stranger", f.vault, calldata("applyAgent", (), ()))
    f.refresh_reference()
