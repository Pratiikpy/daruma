"""Write ``tests/vectors/approvals.json``: approval bodies and ids as the minter computes them.

``gateway/test/unit/engine.test.ts`` sends each request through the gateway's own conversion and requires the same body
and id; ``tests/test_approval.py`` requires the file to be what this script writes. An approval the kernel mints is then
one the gateway accepts, and no other.

    uv run python scripts/approval_vectors.py
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from daruma_core.kernel.approval import Signer, approval_body, approve

OUT = Path(__file__).resolve().parents[1] / "tests" / "vectors" / "approvals.json"
POOL = "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC"
KEYS = [bytes(range(32)), bytes([0xA5] * 32)]
VAULTS = ["0x5FbDB2315678afecb367f032d93F642f64180aa3", "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"]
AGENT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"

TERMS: list[dict[str, Any]] = [
    {"kind": "heartbeat"},
    {"kind": "commit", "commitHash": "0x" + "AB" * 32, "executionHash": "0x" + "0c" * 32},
    {
        "kind": "reveal",
        "id": 7,
        "note": {
            "pool": POOL,
            "above": True,
            "levelTick": -276_314,
            "probBps": 6_000,
            "horizon": 86_400,
            "trade": True,
        },
        "salt": "0x" + "11" * 32,
        "text": '42n: 매수, the pool sits 1.1% under the world — "quoted"',
    },
    {"kind": "settle", "id": 12_345_678_901_234_567_890},
    {
        "kind": "swap",
        "trade": {
            "pool": POOL,
            "buy": True,
            "amountIn": 20_000_000,
            "minOut": 183_761_124_232_603_140,
            "deadline": 1_900_000_110,
            "decisionId": 3,
        },
    },
    {
        "kind": "swap",
        "trade": {
            "pool": POOL.lower(),
            "buy": False,
            "amountIn": 10**24 + 1,
            "minOut": 1,
            "deadline": 1_900_000_000,
            "decisionId": 0,
        },
    },
    {
        "kind": "arb",
        "arb": {
            # checksummed on purpose: both sides must lower-case every address field the same way
            "asset": "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
            "buy": {"kind": 1, "pool": "0xF8365695cCC4fCa53241d7d42bBDC3B2e7d43aE4"},
            "buyFactory": "0x09eE9ECC6e2b458508e05Da7F90E324ae54620d2",
            "sell": {"kind": 0, "pool": POOL},
            "sellFactory": "0x0000000000000000000000000000000000000000",
            "amountIn": 300_000,
            "minProfit": 10**21 + 7,
            "deadline": 1_900_000_060,
        },
    },
    {"kind": "pauseEntries", "reason": "0x" + "44" * 32},
    {"kind": "stopOut", "asset": "0xB210D2120d57b758EE163cFfb43e73728c471Cf1", "maxSliceIn": 10**21},
    {"kind": "checkpoint"},
    {"kind": "refUpdate", "pool": POOL, "tick": -301_524},
    {"kind": "settleUnrevealed", "id": 4},
    {"kind": "anchor", "root": "0x" + "C0" * 32, "fromRecord": 0, "toRecord": 41},
    {
        "kind": "reveal",
        "id": 8,
        "note": {
            "pool": POOL,
            "above": False,
            "levelTick": -305_400,
            "probBps": 5_500,
            "horizon": 3_600,
            "trade": True,
        },
        "salt": "0x" + "EE" * 32,
        "text": "0xAB\n looks like hex but is text",
    },
    {
        "kind": "tighten",
        "mandate": {
            "version": 2,
            "expiry": 1_902_592_000,
            "maxTradeQuote": 20_000_000,
            "dailyNotionalQuote": 100_000_000,
            "dailyCostQuote": 2_000_000,
            "maxTradesPerDay": 4,
            "cooldown": 600,
            "maxAssetBps": 6_000,
            "minCashBps": 3_000,
            "maxSlippageBps": 100,
            "maxSpotTwapBps": 150,
            "maxRefDevBps": 300,
            "maxImpactBps": 100,
            "dailyLossBps": 500,
            "minTradeProbBps": 5_500,
            "stopLossBps": 500,
            "trailingBps": 0,
            "maxHolding": 0,
            "takeProfitBps": 0,
            "exitSlipBps": 100,
            "twapWindow": 1_800,
            "heartbeatTimeout": 7_200,
            "closeOnHalt": True,
        },
    },
]


def vectors() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for i, terms in enumerate(TERMS):
        key = KEYS[i % len(KEYS)]
        chain, ceiling, deadline = (177 if i % 2 else 133), 10**17 + i, 1_900_000_000 + i
        signer = Signer(chain, VAULTS[i % len(VAULTS)], AGENT)
        a = approve(terms, signer, ceiling, deadline, key, ruling_id="")
        out.append(
            {
                "key": key.hex(),
                "chainId": chain,
                "request": a.request(),
                "vault": signer.vault,
                "agent": signer.agent,
                "body": approval_body(signer, terms, ceiling, deadline).decode("utf-8"),
                "approvalId": a.approval_id,
            }
        )
    return out


def render() -> str:
    return json.dumps(vectors(), indent=1, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(render(), encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
