"""Refusals read as the contracts' own words: the error table equals the compiled ABIs, and decodes what the chain sent
on testnet (B8's lapsed swap, a rule fill waiting on the TWAP, HSKSwap's string revert)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from eth_abi.abi import encode
from eth_hash.auto import keccak

from daruma_core.chain.errors import SIGNATURES, describe

OUT = Path(__file__).resolve().parents[2] / "contracts" / "out"


def _sig(e: dict) -> str:  # type: ignore[type-arg]
    def t(i: dict) -> str:  # type: ignore[type-arg]
        if i["type"].startswith("tuple"):
            return "(" + ",".join(t(c) for c in i["components"]) + ")" + str(i["type"])[5:]
        return str(i["type"])

    return f"{e['name']}({','.join(t(i) for i in e['inputs'])})"


@pytest.mark.skipif(not OUT.exists(), reason="needs the compiled contracts (forge build)")
def test_the_table_is_every_error_the_contracts_declare() -> None:
    declared = set()
    for name in ("MandateVault", "ArbExecutor", "DecisionBook", "ReferenceFeed"):
        abi = json.loads((OUT / f"{name}.sol" / f"{name}.json").read_text(encoding="utf-8"))["abi"]
        declared |= {_sig(e) for e in abi if e["type"] == "error"}
    assert set(SIGNATURES) == declared


def test_what_testnet_sent_reads_as_words() -> None:
    assert describe("0xc4e8e383") == "DeadlineInvalid()"
    sel = keccak(b"SpotOffTwap(int256)")[:4].hex()
    assert describe("0x" + sel + encode(["int256"], [-312]).hex()) == "SpotOffTwap(-312)"
    assert describe("0x08c379a0" + encode(["string"], ["TF"]).hex()) == 'Error("TF")'
    assert describe("0xdeadbeef") == "0xdeadbeef"
