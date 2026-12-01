"""The owner's steps on a vault the deploy tool made (B8): on a fork of testnet, with a key made for the test, the
agent is queued and applied after the delay, the vault is funded with USDT bought for HSK, and an operator key is given
gas; each result read back from the chain, and a key that does not own the vault refused."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from daruma_core.chain.quote import quote_exact_input
from daruma_core.chain.reader import Rpc, call_view
from daruma_core.deploy.owner import main as owner
from daruma_core.deploy.tool import Manifest
from fork import ACCOUNTS, anvil
from test_deploy import TESTNET_BLOCK, TESTNET_RPC, _cli_args, _fresh_key, _warp_past

PORT = 18_626
USDT = "0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F"
WHSK = "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6"


@pytest.fixture(scope="module")
def chain() -> Iterator[Rpc]:
    proc, rpc = anvil(PORT, TESTNET_RPC, TESTNET_BLOCK, 133)
    rpc.request("anvil_setBlockTimestampInterval", [2])
    try:
        yield rpc
    finally:
        proc.terminate()


@pytest.mark.fork
def test_the_owner_appoints_the_agent_funds_the_vault_and_pays_an_operators_gas(chain: Rpc, tmp_path: Path) -> None:
    from daruma_core.deploy.__main__ import main as deploy

    address, key = _fresh_key()
    chain.request("anvil_setBalance", [address, hex(10**21)])
    keys = tmp_path / "k.env"
    keys.write_text(f"KEY={key}\nADDRESS={address}\n", encoding="utf-8")
    manifest = tmp_path / "133.json"
    args = [a.replace("18622", str(PORT)) for a in _cli_args(keys, manifest)]
    assert deploy(args) == 0
    _warp_past(chain, Manifest.load(manifest).data["listing"])
    assert deploy(args) == 0
    vault = Manifest.load(manifest).data["contracts"]["vault"]
    base = ["--manifest", str(manifest), "--key-file", str(keys), "--key-var", "KEY", "--address-var", "ADDRESS",
            "--rpc", f"http://127.0.0.1:{PORT}"]  # fmt: skip
    agent = ACCOUNTS["agent"]
    assert owner([*base, "appoint", agent, "--days", "30", "--budget", "100"]) == 0
    head = chain.request("eth_getBlockByNumber", ["latest", False])
    _warp_past(chain, f"waiting until {int(head['timestamp'], 16) + 3_600}")
    assert owner([*base, "apply-agent"]) == 0
    (got,) = call_view(chain, vault, "agent", (), ("address",), (), "latest")
    assert str(got).lower() == agent.lower()
    (budget,) = call_view(chain, vault, "agentBudgetQuote", (), ("uint128",), (), "latest")
    assert int(budget) == 100 * 10**18, "testnet USDT has 18 decimals"
    # F9b: the funding swap goes through whichever WHSK/USDT pool quotes the most, quoted here on our own first
    quotes = {
        fee: quote_exact_input(chain, 133, WHSK, USDT, fee, 10**16, 1, "latest") for fee in (100, 500, 3000, 10_000)
    }
    best = max(q.amount_out for q in quotes.values() if q.ok)
    assert owner([*base, "fund", "0.01"]) == 0
    (held,) = call_view(chain, USDT, "balanceOf", ("address",), ("uint256",), (vault,), "latest")
    assert int(held) >= best * 9_900 // 10_000, (int(held), {f: q.amount_out for f, q in quotes.items()})
    (nav,) = call_view(chain, vault, "nav", (), ("uint256",), (), "latest")
    assert int(nav) == int(held)
    keeper = ACCOUNTS["stranger"]
    before = int(chain.request("eth_getBalance", [keeper, "latest"]), 16)
    assert owner([*base, "gas", keeper, "0.005"]) == 0
    assert int(chain.request("eth_getBalance", [keeper, "latest"]), 16) - before == 5 * 10**15
    other, other_key = _fresh_key()
    chain.request("anvil_setBalance", [other, hex(10**20)])
    wrong = tmp_path / "w.env"
    wrong.write_text(f"KEY={other_key}\nADDRESS={other}\n", encoding="utf-8")
    refused = ["--manifest", str(manifest), "--key-file", str(wrong), "--key-var", "KEY", "--address-var", "ADDRESS",
               "--rpc", f"http://127.0.0.1:{PORT}", "gas", keeper, "0.001"]  # fmt: skip
    assert owner(refused) == 1, "a key that is not the recorded owner is refused before anything is sent"
