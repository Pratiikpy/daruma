"""The deploy (B10): the code checks offline, then the whole tool on forks. On mainnet, three pools are listed in turn
by the unlocked owner. On testnet, the CLI runs with a real key file, so the pool's history is filled by swaps the key
signs. Each must be refused: a wrong network, a wrong table, a key that is not the address given. The tool must resume
after a broadcast without broadcasting again, respect a guardian's cancel and wait for a pool someone else queued. A
visitor's check must pass a true manifest and name what is wrong with a false one."""

from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.deploy import artifacts
from daruma_core.deploy.__main__ import main as cli
from daruma_core.deploy.arb import problems as arb_problems
from daruma_core.deploy.tool import NETWORKS, DeployError, Manifest, Settings, run
from fork import ACCOUNTS, CONTRACTS, POOL, anvil, calldata

OUT = CONTRACTS / "out"
WETH_POOL = "0xb92b79ed6b370d5cfee2e14b1d0983c258304c16"
WBTC_POOL = "0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a"
TESTNET_RPC = "https://testnet.hsk.xyz"
TESTNET_BLOCK = 36_342_000
TESTNET_POOL = "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab"
RULES = "src/libraries/MandateRules.sol:MandateRules"
SLOT0 = ("uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool")
DONE: dict[int, dict[str, Any]] = {}
"""Each network's manifest from the full runs below, compared at the end."""


def _onchain_like(art: artifacts.Artifact, libs: dict[str, str], own: str) -> bytes:
    """What a correct deploy of ``art`` at ``own`` looks like: links filled, immutables written."""
    code = artifacts.linked(art, libs)
    for key, ranges in art.immutables.items():
        for start, length in ranges:
            value = bytes.fromhex(own[2:]).rjust(length, b"\0") if key == artifacts.SELF_ADDRESS else b"\x07" * length
            code[start : start + length] = value[-length:]
    return bytes(code)


def test_a_library_matches_only_at_its_own_address_with_its_own_links() -> None:
    art = artifacts.load(OUT, "src/libraries/VaultAdmin.sol", "VaultAdmin")
    assert art.links and artifacts.SELF_ADDRESS in art.immutables, "VaultAdmin links MandateRules and knows itself"
    own, rules = "0x" + "ab" * 20, "0x" + "cd" * 20
    code = _onchain_like(art, {RULES: rules}, own)
    assert artifacts.mismatches(art, code, {RULES: rules}, own) == []
    assert artifacts.linked_libraries(art, code) == {RULES: rules}
    moved = artifacts.mismatches(art, code, {RULES: rules}, "0x" + "ee" * 20)
    assert moved and "own address" in moved[0], "the same code at another address is not this deploy's library"
    relinked = artifacts.mismatches(art, code, {RULES: "0x" + "11" * 20}, own)
    assert relinked and "differs" in relinked[0]
    flipped = bytearray(code)
    flipped[len(flipped) // 2] ^= 0xFF
    assert "differs" in artifacts.mismatches(art, bytes(flipped), {RULES: rules}, own)[0]
    with pytest.raises(artifacts.ArtifactError, match="did not record"):
        artifacts.mismatches(art, code, {}, own)


def test_creation_code_and_its_arguments_are_told_apart_and_create2_is_recomputed() -> None:
    art = artifacts.load(OUT, "src/ReferenceFeed.sol", "ReferenceFeed")
    args = bytes(12) + bytes.fromhex("ab" * 20) + bytes(12) + bytes.fromhex("cd" * 20)
    problems, rest = artifacts.creation_args(art, art.creation + args, {})
    assert problems == [] and rest == args
    tampered = bytearray(art.creation)
    tampered[100] ^= 1
    assert artifacts.creation_args(art, bytes(tampered) + args, {})[0], "other creation code is refused"
    assert [artifacts.abi_type(i) for i in art.constructor or []] == ["address", "address"]
    # EIP-1014's own example: deployer 0x0, salt 0, init code 0x00
    assert (
        artifacts.create2_address("0x" + "00" * 20, bytes(32), b"\x00") == "0x4d1a2e2bb4f88f0250f26ffff098b0b30b26bf38"
    )


def test_the_compiled_hash_ignores_links_and_immutables_only() -> None:
    art = artifacts.load(OUT, "src/MandateVault.sol", "MandateVault")
    assert art.compiler.startswith("0.8.28") and art.settings["viaIR"] is True
    h = artifacts.compiled_hash(art)
    assert h == artifacts.compiled_hash(art) and h.startswith("0x") and len(h) == 66
    assert artifacts.mismatches(art, b"", {}, "0x" + "00" * 20) == [f"{art.name}: no code at 0x{'00' * 20}"]


def _settings(port: int, chain: int, tmp: Path, **kw: Any) -> Settings:
    return Settings(
        network=NETWORKS[chain], rpc_url=f"http://127.0.0.1:{port}", contracts_dir=CONTRACTS,
        manifest_path=tmp / f"{chain}.json", guardian=ACCOUNTS["guardian"], keeper=ACCOUNTS["keeper"],
        deployer=ACCOUNTS["owner"], sender=ACCOUNTS["owner"], local=True, **kw,
    )  # fmt: skip


def _warp_past(rpc: Rpc, state: str) -> None:
    until = int(state.rsplit(" ", 1)[1])
    # the next block's time set outright: a fork mining at a fixed interval does not take a relative jump
    rpc.request("evm_setNextBlockTimestamp", [hex(until + 1)])
    rpc.request("evm_mine", [])


def _until_listed(rpc: Rpc, st: Settings) -> list[str]:
    states = [run(st)]
    while states[-1] != "listed":
        assert states[-1].startswith("waiting until"), states
        _warp_past(rpc, states[-1])
        states.append(run(st))
    return states


@pytest.fixture(scope="module")
def mainnet() -> Iterator[Rpc]:
    proc, rpc = anvil(18_620)
    try:
        yield rpc
    finally:
        proc.terminate()


@pytest.mark.fork
def test_mainnet_deploys_checks_its_code_and_lists_three_pools_in_turn(mainnet: Rpc, tmp_path: Path) -> None:
    st = _settings(18_620, 177, tmp_path)
    states = _until_listed(mainnet, st)
    assert len(states) == 4, "one wait per pool: the vault holds one pending pool at a time"
    m = Manifest.load(st.manifest_path).data
    assert m["codeChecked"] is True and set(m["contracts"]) == {"feed", "book", "vault", "arb"}
    assert len(m["libraries"]) == 5 and len(m["compiledHashes"]) == 8
    # the arbitrage executor: created and both venues approved, by the vault's owner, then checked on chain
    assert [t["function"] for t in m["arbTransactions"]][1:] == ["setFactory(address,uint8,uint16)"] * 2
    assert arb_problems(st, Manifest.load(st.manifest_path), m["contracts"]["arb"]) == []
    assert m["preflight"]["blockTimeS"] == pytest.approx(2.0, abs=0.2)
    assert all(v == "listed" for v in m["pools"].values()) and len(m["pools"]) == 3
    assert m["sources"]["state"].startswith("not verified: a local fork")
    assert m["initialMandate"][0] == 1, "the vault was built with mandate version 1"
    vault, feed = m["contracts"]["vault"], m["contracts"]["feed"]
    (count,) = call_view(mainnet, vault, "poolCount", (), ("uint256",), (), "latest")
    assert int(count) == 3
    for pool in m["pools"]:
        ref = call_view(mainnet, feed, "refOf", ("address",), ("int24", "uint64", "uint24"), (pool,), "latest")
        spot = int(call_view(mainnet, pool, "slot0", (), SLOT0, (), "latest")[1])
        assert abs(int(ref[0]) - spot) < 500, f"{pool}'s starting reference is its average, within a step of spot"
    assert run(st) == "listed", "a run after the end changes nothing"
    assert Manifest.load(st.manifest_path).data["transactions"] == m["transactions"]
    DONE[177] = m


@pytest.mark.fork
def test_a_stopped_run_resumes_from_forges_record_and_never_broadcasts_twice(mainnet: Rpc, tmp_path: Path) -> None:
    st = _settings(18_620, 177, tmp_path)
    run(st)
    m = Manifest.load(st.manifest_path).data
    nonce = mainnet.request("eth_getTransactionCount", [ACCOUNTS["owner"], "latest"])
    # as if the run had stopped right after the broadcast, before it wrote down what it deployed
    stopped = {k: v for k, v in m.items() if k in {"preflight", "broadcast"}}
    Manifest(stopped).save(st.manifest_path)
    run(st)
    again = Manifest.load(st.manifest_path).data
    assert again["contracts"] == m["contracts"] and again["libraries"] == m["libraries"]
    assert mainnet.request("eth_getTransactionCount", [ACCOUNTS["owner"], "latest"]) == nonce, "nothing sent twice"


@pytest.mark.fork
def test_a_guardians_cancel_stops_the_tool_and_a_pool_queued_by_hand_blocks_it(mainnet: Rpc, tmp_path: Path) -> None:
    st = _settings(18_620, 177, tmp_path)
    first = run(st)
    assert first.startswith("waiting until")
    vault = Manifest.load(st.manifest_path).data["contracts"]["vault"]
    mainnet.request("eth_sendTransaction", [{"from": ACCOUNTS["guardian"], "to": vault,
                                             "data": calldata("cancelPool", (), ())}])  # fmt: skip
    cancelled = run(st)
    assert cancelled.startswith("cancelled:") and "--requeue" in cancelled
    st.requeue = (POOL,)
    assert run(st).startswith("waiting until"), "queued again only when told to"
    assert len(st.requeue) == 0, "one override for one veto"
    mainnet.request("eth_sendTransaction", [{"from": ACCOUNTS["guardian"], "to": vault,
                                             "data": calldata("cancelPool", (), ())}])  # fmt: skip
    mainnet.request("evm_mine", [])
    assert run(st).startswith("cancelled:"), "a second veto stops the tool again"
    st.requeue = (POOL,)
    assert run(st).startswith("waiting until")
    # the owner queues another pool by hand: the tool waits for it instead of failing
    h = mainnet.request("eth_sendTransaction", [{"from": ACCOUNTS["owner"], "to": vault, "data": calldata(
        "queuePool", ("address", "uint128"), (WBTC_POOL, 0))}])  # fmt: skip
    mainnet.request("evm_mine", [])
    receipt = mainnet.request("eth_getTransactionReceipt", [h])
    assert receipt is not None and receipt["status"] == "0x1", receipt
    pending = call_view(mainnet, vault, "pendingPoolState", (), ("address", "uint128", "uint64"), (), "latest")
    assert str(pending[0]).lower() == WBTC_POOL.lower(), pending
    blocked = run(st)
    assert blocked.startswith("blocked:") and WBTC_POOL.lower() in blocked.lower()


@pytest.mark.fork
def test_the_wrong_network_and_a_wrong_table_are_refused(mainnet: Rpc, tmp_path: Path) -> None:
    with pytest.raises(DeployError, match="not testnet"):
        run(_settings(18_620, 133, tmp_path))
    # a pool that is not what the table says: the WETH/USDT address given the WHSK/USDT pool's code, whose tokens are
    # immutables written into it
    code = mainnet.request("eth_getCode", [POOL, "latest"])
    mainnet.request("anvil_setCode", [WETH_POOL, code])
    with pytest.raises(DeployError, match="not its asset and USDT"):
        run(_settings(18_620, 177, tmp_path / "table"))


def _fresh_key() -> tuple[str, str]:
    """A throwaway key made for this test alone: nothing holding value, and no key written into the repository."""
    out = subprocess.run(["cast", "wallet", "new", "--json"], capture_output=True, text=True, check=True).stdout
    w = json.loads(out)[0]
    return str(w["address"]), str(w["private_key"])


@pytest.fixture(scope="module")
def testnet() -> Iterator[Rpc]:
    proc, rpc = anvil(18_622, TESTNET_RPC, TESTNET_BLOCK, 133)
    rpc.request("anvil_setBlockTimestampInterval", [2])  # blocks two seconds apart, as on the chain
    try:
        yield rpc
    finally:
        proc.terminate()


def _cli_args(keys: Path, manifest: Path) -> list[str]:
    return ["testnet", "--key-file", str(keys), "--key-var", "KEY", "--address-var", "ADDRESS", "--guardian",
            ACCOUNTS["guardian"], "--keeper", ACCOUNTS["keeper"], "--rpc", "http://127.0.0.1:18622", "--local",
            "--manifest", str(manifest)]  # fmt: skip


@pytest.mark.fork
def test_a_key_that_is_not_the_address_given_stops_before_anything_is_sent(testnet: Rpc, tmp_path: Path) -> None:
    address, key = _fresh_key()
    other, _ = _fresh_key()
    testnet.request("anvil_setBalance", [address, hex(10**21)])
    keys = tmp_path / "k.env"
    keys.write_text(f'KEY="{key}"\nADDRESS={other}\n', encoding="utf-8")
    assert cli(_cli_args(keys, tmp_path / "m.json")) == 1
    assert testnet.request("eth_getTransactionCount", [address, "latest"]) == "0x0", "nothing was sent"


@pytest.mark.fork
def test_testnet_with_a_real_key_fills_a_thin_pools_history_and_lists_it(testnet: Rpc, tmp_path: Path) -> None:
    before = call_view(testnet, TESTNET_POOL, "slot0", (), SLOT0, (), "latest")
    assert int(before[3]) < 240, "the testnet pool starts with a short history"
    address, key = _fresh_key()
    testnet.request("anvil_setBalance", [address, hex(10**21)])
    keys = tmp_path / "k.env"
    keys.write_text(f"KEY='{key}'\nADDRESS={address}\n", encoding="utf-8")  # a quoted value is read as the key
    manifest = tmp_path / "133.json"
    assert cli(_cli_args(keys, manifest)) == 0
    _warp_past(testnet, Manifest.load(manifest).data["listing"])
    assert cli(_cli_args(keys, manifest)) == 0
    m = Manifest.load(manifest).data
    assert m["listing"] == "listed" and m["deployer"].lower() == address.lower()
    (owner,) = call_view(testnet, m["contracts"]["vault"], "owner", (), ("address",), (), "latest")
    assert str(owner).lower() == address.lower(), "the key's own address owns the vault"
    after = call_view(testnet, TESTNET_POOL, "slot0", (), SLOT0, (), "latest")
    assert int(after[4]) == 240 and int(after[3]) == 240, "the longer history is reserved and in use"
    filled = m["filled"][TESTNET_POOL]
    assert filled["before"] == int(before[3]) and filled["after"] == 240
    assert filled["swaps"] >= int(before[3]) - int(before[2])
    sent = filled["transactions"]
    assert len(sent) >= 2 * filled["swaps"] + 1, "the wrap, then an approval and a swap each, all recorded"
    for h in sent[:3]:
        assert testnet.request("eth_getTransactionReceipt", [h])["status"] == "0x1"
    for token in ("0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6", "0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F"):
        (left,) = call_view(testnet, token, "allowance", ("address", "address"), ("uint256",),
                            (address, "0xa6914E66690c6794244B5f66a09eAEbf66254237"), "latest")  # fmt: skip
        assert left == 0, "no allowance is left with the router, which lets anyone pull an approved amount"
    DONE[133] = m


@pytest.mark.fork  # it compares the two fork deployments above, so it runs only with them
def test_testnet_and_mainnet_run_the_same_compiled_code() -> None:
    from daruma_core.deploy.check import same_code

    assert set(DONE) == {133, 177}, "both full runs above must have passed"
    assert same_code([DONE[177], DONE[133]]) == []
    assert DONE[177]["libraries"] == DONE[133]["libraries"], "CREATE2 places the same libraries at the same addresses"


@pytest.fixture
def clean_mainnet() -> Iterator[Rpc]:
    """A fork no other test has touched."""
    proc, rpc = anvil(18_624)
    try:
        yield rpc
    finally:
        proc.terminate()


@pytest.mark.fork
def test_a_visitor_checks_a_manifest_and_names_what_is_wrong(clean_mainnet: Rpc, tmp_path: Path) -> None:
    from daruma_core.deploy.check import main, manifest_problems, same_code

    rpc = clean_mainnet
    st = _settings(18_624, 177, tmp_path)
    _until_listed(rpc, st)
    data = Manifest.load(st.manifest_path).data
    assert manifest_problems(rpc, data, CONTRACTS) == []
    assert main([str(st.manifest_path), "--rpc", "177=http://127.0.0.1:18624"]) == 0
    swapped = json.loads(json.dumps(data))
    swapped["contracts"]["feed"], swapped["contracts"]["book"] = data["contracts"]["book"], data["contracts"]["feed"]
    found = manifest_problems(rpc, swapped, CONTRACTS)
    assert any("creation transaction made" in p for p in found), found
    wrong_keeper = {**data, "keeper": ACCOUNTS["stranger"]}
    assert any("built with" in p for p in manifest_problems(rpc, wrong_keeper, CONTRACTS))
    partial = {k: v for k, v in data.items() if k != "transactions"}
    assert manifest_problems(rpc, partial, CONTRACTS) == ["the manifest lacks transactions"]
    renamed = {**data, "network": "testnet"}
    assert manifest_problems(rpc, renamed, CONTRACTS) == ["the manifest calls chain 177 'testnet'"]
    missing_pool = {**data, "pools": {p: s for p, s in data["pools"].items() if p.lower() != POOL.lower()}}
    assert any("which the manifest does not name" in p for p in manifest_problems(rpc, missing_pool, CONTRACTS))
    other = {**data, "chainId": 133, "compiledHashes": {**data["compiledHashes"], "x": "0x00"}}
    assert same_code([data, other]) == ["chain 133 runs other compiled code than chain 177"]


def test_the_explorers_api_tells_a_verified_contract_from_an_unverified_address() -> None:
    from daruma_core.deploy.tool import explorer_verified

    router = {177: "0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3", 133: "0xa6914E66690c6794244B5f66a09eAEbf66254237"}
    for chain, address in router.items():
        assert explorer_verified(NETWORKS[chain], address), f"HSKSwap's router is verified on chain {chain}'s explorer"
        assert not explorer_verified(NETWORKS[chain], ACCOUNTS["stranger"]), "an account with no code is not"


def test_the_key_is_taken_out_of_forges_output_in_every_form_it_could_be_printed() -> None:
    from daruma_core.deploy.tool import redact

    key = "0x" + "ab12" * 16
    text = f"pk {key} upper {key[2:].upper()} decimal {int(key, 16)} end"
    out = redact(text, key)
    assert key[2:] not in out.lower() and str(int(key, 16)) not in out and out.count("<key>") == 3


def test_a_fill_the_deployer_cannot_pay_for_is_refused_before_anything_is_sent() -> None:
    from daruma_core.deploy.listing import _afford

    class Node:
        def request(self, method: str, params: list[object]) -> str:
            return {"eth_gasPrice": hex(10**9), "eth_getBalance": hex(10**15)}[method]

    st = _settings(1, 133, Path("."))
    with pytest.raises(DeployError, match="filling the history takes 60 swaps"):
        _afford(st, Node(), 60)  # type: ignore[arg-type]
    rich = type(
        "Rich", (), {"request": lambda self, m, p: {"eth_gasPrice": hex(10**9), "eth_getBalance": hex(10**18)}[m]}
    )
    _afford(st, rich(), 60)


@pytest.mark.fork
def test_a_broadcast_that_sent_nothing_is_sent_again_and_an_expired_queue_is_queued_again(
    clean_mainnet: Rpc, tmp_path: Path
) -> None:
    mainnet = clean_mainnet
    st = _settings(18_624, 177, tmp_path)
    nonce = int(mainnet.request("eth_getTransactionCount", [ACCOUNTS["owner"], "pending"]), 16)
    # as if forge had failed before sending: the nonce saved, no record, nothing on chain
    Manifest({"broadcast": {"nonce": nonce, "startedAt": 0, "table": []}, "preflight": {}}).save(st.manifest_path)
    first = run(st)
    assert first.startswith("waiting until"), first
    m = Manifest.load(st.manifest_path).data
    assert set(m["contracts"]) == {"feed", "book", "vault"} and m["codeChecked"] is True
    # the queue lapses: the vault's seven-day window passes without anyone applying it
    until = int(first.rsplit(" ", 1)[1])
    mainnet.request("evm_setNextBlockTimestamp", [hex(until + 7 * 86_400 + 60)])
    mainnet.request("evm_mine", [])
    again = run(st)
    assert again.startswith("waiting until") and int(again.rsplit(" ", 1)[1]) > until + 7 * 86_400, again
