"""Paper and live differ only in the endpoint (PRD Q1's acceptance, F1 done check 6): the one function that writes every
service's configuration, given the same deployment at two endpoints, gives configurations that differ in the endpoint
and nothing else."""

from __future__ import annotations

from pathlib import Path

from daruma_core.paper.launch import Files, configs

CONTRACTS = {"vault": "0xc0b4", "book": "0x6bc3", "feed": "0x389b", "arb": "0xc139"}
MANIFEST = {
    "chainId": 177,
    "contracts": CONTRACTS,
    "transactions": [{"block": 30_811_600}, {"block": 30_811_590}],
}
SECRETS = {"token": "t" * 64, "relay": "r" * 64}
PAPER = "http://127.0.0.1:18745"
LIVE = "https://mainnet.hsk.xyz"


def _diff(a: dict[str, dict[str, str]], b: dict[str, dict[str, str]]) -> dict[str, set[str]]:
    return {svc: {k for k in a[svc] if a[svc][k] != b[svc][k]} | set(a[svc]) ^ set(b[svc]) for svc in a}


def test_paper_and_live_differ_only_in_the_endpoint(tmp_path: Path) -> None:
    f = Files(tmp_path)
    paper, live = configs(PAPER, MANIFEST, f, SECRETS), configs(LIVE, MANIFEST, f, SECRETS)
    assert set(paper) == set(live) == {"gateway", "app", "agent"}
    assert _diff(paper, live) == {"gateway": {"GATEWAY_RPC_URL"}, "app": {"DARUMA_RPC_URL"}, "agent": {"--rpc"}}
    assert paper["gateway"]["GATEWAY_RPC_URL"] == paper["app"]["DARUMA_RPC_URL"] == paper["agent"]["--rpc"] == PAPER
    assert paper["app"]["DARUMA_FROM_BLOCK"] == "30811590", "the deployment's first block, from its manifest"


def test_no_key_appears_in_a_configuration_only_where_it_is_kept(tmp_path: Path) -> None:
    cfg = configs(PAPER, MANIFEST, Files(tmp_path), SECRETS)
    # keys are named by their files; the configuration carries paths, never a private key
    for svc in cfg.values():
        for k, v in svc.items():
            assert "PRIVATE_KEY" not in k
            assert not (v.startswith("0x") and len(v) == 66), (k, v)


def test_the_executor_is_wired_only_when_the_deployment_has_one(tmp_path: Path) -> None:
    without = {**MANIFEST, "contracts": {k: v for k, v in CONTRACTS.items() if k != "arb"}}
    cfg = configs(PAPER, without, Files(tmp_path), SECRETS)
    assert "GATEWAY_ARB" not in cfg["gateway"] and "DARUMA_ARB" not in cfg["app"]
