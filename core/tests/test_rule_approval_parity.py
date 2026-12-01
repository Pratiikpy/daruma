"""A rule's fill (HUMAN 14) is approved by the kernel and checked by the gateway, each computing the approval id from
its own code. This runs the gateway's own functions on the request the core would send, and requires the same id: a
field the two canonical forms write differently (a wide integer, the signature's case) would refuse every fill."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from daruma_core.kernel.approval import Signer, approve

GATEWAY = Path(__file__).resolve().parents[2] / "gateway"
KEY = bytes(range(32))

SCRIPT = """
import { termsFromRequest } from "./src/http/intents.ts";
import { approvalIdFor } from "./src/engine/engine.ts";
const req = JSON.parse(process.argv[2]);
const id = approvalIdFor(Uint8Array.from(req.key), req.wiring, {
  terms: termsFromRequest(req.request.terms),
  feeCeilingWei: BigInt(req.request.feeCeilingWei),
  deadlineUnix: req.request.deadlineUnix,
});
console.log(id);
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="needs node to run the gateway's code")
def test_the_kernel_and_the_gateway_compute_the_same_id_for_a_rule_fill(tmp_path: Path) -> None:
    signer = Signer(133, "0x58767CDfC12aA4b289f2cB330b35960058Db58Fa", "0x846FDb73b9F68Aa2237e972A9b2e1bcA853Eb0eE")
    terms = {
        "kind": "ruleFill",
        "rule": {
            "pool": "0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab",
            "buy": True,
            "limitTick": -42_050,
            "total": 20 * 10**18,
            "maxPerFill": 10 * 10**18,
            "minInterval": 600,
            "expiry": 1_800_000_000,
            "salt": 2**200 + 7,
        },
        "signature": "0x" + "AB" * 65,
        "amountIn": 5 * 10**18,
        "minOut": 12345678901234567,
        "deadline": 1_796_200_000,
    }
    a = approve(terms, signer, 10**15, 1_796_200_000, KEY, "test")
    req = {
        "key": list(KEY),
        "wiring": {"chainId": signer.chain_id, "vault": signer.vault, "agent": signer.agent},
        "request": a.request(),
    }
    script = GATEWAY / "parity-rule.tmp.mts"
    script.write_text(SCRIPT, encoding="utf-8")
    try:
        done = subprocess.run(["node", "--import", "tsx", str(script.name), json.dumps(req)], cwd=GATEWAY,
                              capture_output=True, text=True, timeout=120, check=False)  # fmt: skip
    finally:
        script.unlink(missing_ok=True)
    assert done.returncode == 0, done.stderr[-2000:]
    assert done.stdout.strip() == a.approval_id
