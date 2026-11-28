"""The token safety verdict the kernel takes (PRD P11): certified only when conclusive and safe, for this chain, token,
pool and quote token, recent, on the code the token has at the block, and with no control that could change it without
changing its code; read from the gateway over HTTP with its token; recorded with its evidence."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, cast

import pytest
from eth_hash.auto import keccak

from daruma_core.chain.reader import Rpc
from daruma_core.chain.safety import SafetyError, certify, fetch
from daruma_core.ledger.chain import Ledger, Signer, verify_directory
from daruma_core.ledger.recorder import Recorder, RecordError

ASSET = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"
POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
QUOTE = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"
CODE = bytes.fromhex("6080604052")
IMPL = "0x1111111111111111111111111111111111111111"
IMPL_CODE = bytes.fromhex("60016002")
BLOCK = 30_751_100


class Node:
    def __init__(self, code: dict[str, bytes]) -> None:
        self.code = {k.lower(): v for k, v in code.items()}

    def request(self, method: str, params: list[Any]) -> str:
        assert method == "eth_getCode"
        return "0x" + self.code.get(str(params[0]).lower(), b"").hex()


def node(token_code: bytes = CODE, impl_code: bytes = IMPL_CODE) -> Rpc:
    return cast(Rpc, Node({ASSET: token_code, IMPL: impl_code}))


def verdict(**over: Any) -> dict[str, Any]:
    v = {"chainId": 177, "token": ASSET, "pool": POOL, "quoteToken": QUOTE, "tokenCodeHash": "0x" + keccak(CODE).hex(),
         "safe": True, "conclusive": True, "reasons": [], "forkBlock": "30751000",
         "controls": {"verdict": "none", "implementation": None, "why": "no owner, pause switch, proxy or bridge"},
         "vectors": [{"label": "10 USDT, a fresh holder", "outcome": "ok"}]}  # fmt: skip
    return {**v, **over}


def judge(rpc: Rpc, v: dict[str, Any], **kw: Any) -> Any:
    args: dict[str, Any] = {"asset": ASSET, "pool": POOL, "quote": QUOTE, "chain_id": 177, "block": "latest",
                            "block_number": BLOCK}  # fmt: skip
    return certify(rpc, v, **{**args, **kw})


def test_a_safe_verdict_certifies_only_its_own_token_pool_chain_and_code() -> None:
    rpc = node()
    assert judge(rpc, verdict(), asset=ASSET.lower()).certified
    assert "chain" in judge(rpc, verdict(), chain_id=133).why
    assert "is for" in judge(rpc, verdict(), asset="0xefd4bC9afD210517803f293ABABd701CaeeCdfd0").why
    assert "made on the pool" in judge(rpc, verdict(), pool="0xb92b79ed6b370d5cfee2e14b1d0983c258304c16").why
    assert "quote token" in judge(rpc, verdict(quoteToken=ASSET)).why
    assert "could not finish" in judge(rpc, verdict(conclusive=False)).why
    assert "blocks before" in judge(rpc, verdict(), block_number=BLOCK + 20_000).why
    assert "not the code that was tested" in judge(node(CODE + b"\x00"), verdict()).why
    failed = verdict(safe=False, reasons=["10 USDT, a fresh holder: the token cannot be sold"])
    assert "cannot be sold" in judge(rpc, failed).why


def test_only_a_token_nobody_can_change_or_a_standard_bridged_one_is_certified() -> None:
    rpc = node()
    owned = verdict(controls={"verdict": "controlled", "why": "an owner, 0xabc, may change it"})
    assert "changed without changing its code" in judge(rpc, owned).why
    bridged = verdict(controls={"verdict": "standard-bridge", "implementation": None, "why": "the standard bridge"})
    assert judge(rpc, bridged).certified


def test_a_proxys_implementation_is_part_of_the_code_that_was_tested() -> None:
    pinned = "0x" + keccak(CODE + IMPL_CODE).hex()
    proxy = verdict(tokenCodeHash=pinned, controls={"verdict": "standard-bridge", "implementation": IMPL, "why": "x"})
    assert judge(node(), proxy).certified
    upgraded = judge(node(impl_code=IMPL_CODE + b"\x01"), proxy)
    assert not upgraded.certified and "not the code that was tested" in upgraded.why


def test_the_verdict_is_read_from_the_gateway_with_its_token() -> None:
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen.append(f"{self.path} {self.headers.get('authorization')}")
            good = self.headers.get("authorization") == "Bearer t0ken"
            body = json.dumps({"chainId": 177, "cached": False, "safety": verdict()} if good else {"error": "no"})
            self.send_response(200 if good else 401)
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, *_: Any) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        assert fetch(url, "t0ken", POOL)["safe"] is True
        assert seen[0] == f"/v1/pools/{POOL}/safety Bearer t0ken"
        with pytest.raises(SafetyError, match="HTTP 401"):
            fetch(url, "wrong", POOL)
    finally:
        server.shutdown()


def test_a_verdict_is_recorded_with_its_evidence(tmp_path: Path) -> None:
    key = bytes(range(32))
    lg = Ledger(tmp_path / "r", Signer(key))
    lg.genesis(chain_id=177, vault=POOL, book=POOL, policy_hash="00" * 32)
    Recorder(lg).safety(verdict(), True, "bought, passed on, held and sold on a fork at block 30751000")
    with pytest.raises(RecordError, match="fork block"):
        Recorder(lg).safety({"safe": True}, True, "no evidence")
    assert lg.body_of(1)["certified"] is True
    assert verify_directory(lg.dir, Signer(key).public_key).ok
    lg.close()


def test_the_certificate_reaches_the_kernel_which_refuses_a_buy_of_an_unsafe_token(tmp_path: Path) -> None:
    import dataclasses

    from daruma_core.chain.safety import certificate
    from daruma_core.kernel.kernel import rule
    from kbuild import facts, pool, proposal

    answers = {"safe": verdict(), "unsafe": verdict(safe=False, reasons=["10 USDT: the token cannot be sold"])}
    current = {"name": "unsafe"}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"safety": answers[current["name"]]}).encode())

        def log_message(self, *_: Any) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    key = bytes(range(32))
    lg = Ledger(tmp_path / "r", Signer(key))
    lg.genesis(chain_id=177, vault=POOL, book=POOL, policy_hash="00" * 32)
    args: dict[str, Any] = {"asset": ASSET, "pool": POOL, "quote": QUOTE, "chain_id": 177, "block": "latest",
                            "block_number": BLOCK}  # fmt: skip
    try:
        base = facts()
        for name, approved in (("unsafe", False), ("safe", True)):
            current["name"] = name
            cert = certificate(url, "t", node(), Recorder(lg), **args)
            f = dataclasses.replace(base, pool=pool(token_certified=cert.certified))
            r = rule(proposal(), f)
            assert r.approved is approved, (name, r.binding_reason)
            if not approved:
                assert r.binding_gate == 4 and "token safety certificate" in r.binding_reason
        down = certificate("http://127.0.0.1:9", "t", node(), Recorder(lg), **args)
        assert not down.certified and "could not be read" in down.why, "an unreachable check certifies nothing"
    finally:
        server.shutdown()
    kinds = [lg.entry(i).kind for i in range(lg.count())]
    assert kinds.count("safety") == 2, "each verdict the kernel took is in the record"
    assert verify_directory(lg.dir, Signer(key).public_key).ok
    lg.close()
