"""Write ``packages/verify/test/fixture/``: a record the core writes, for the browser verifier's tests.

Deterministic: a fixed test key (it signs nothing anywhere else) and a fixed clock that crosses UTC midnight, with an
entry of every kind and free text in Korean. ``tests/test_ledger_fixture.py`` requires the files to be what this
script writes; ``packages/verify/test/ledger.test.ts`` requires the TypeScript verifier to reach the same head.

    uv run python scripts/ledger_fixture.py
"""

from __future__ import annotations

import json
import shutil
import tempfile
from pathlib import Path

from daruma_core.ledger.anchors import Anchored, next_range
from daruma_core.ledger.chain import Ledger, Signer, verify

OUT = Path(__file__).resolve().parents[2] / "packages" / "verify" / "test" / "fixture"
KEY = bytes(range(100, 132))
TIMES = [f"2026-11-28T23:59:{s:02d}Z" for s in range(50, 60)] + [f"2026-11-29T00:00:{s:02d}Z" for s in range(0, 12)]


def build(directory: Path) -> tuple[Ledger, list[Anchored]]:
    it = iter(TIMES)
    lg = Ledger(directory, Signer(KEY), lambda: next(it))
    lg.genesis(chain_id=133, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    lg.append("snapshot", {"factsHash": "cd" * 32, "facts": {"block": 30_751_000, "spotTick": -301_656}})
    lg.append("ruling", {"rulingId": "ef" * 32, "snapshot": 1, "approvedAmountIn": 3_000_000, "refused": False})
    lg.append(
        "ruling",
        {
            "rulingId": "12" * 32,
            "snapshot": 1,
            "approvedAmountIn": 0,
            "refused": True,
            "bindingReason": "gate 8 frequency: cooling down until 1795853367",
        },
    )
    lg.append("approval", {"approvalId": "0x" + "34" * 32, "ruling": 2, "terms": {"kind": "heartbeat"}})
    lg.append(
        "decision",
        {
            "decisionId": 7,
            "note": {"probBps": 6_000, "levelTick": -301_626},
            "text": "매수: 풀이 세계 가격보다 1.1% 낮습니다",
            "commitHash": "0x" + "56" * 32,
        },
    )
    lg.append("intent", {"intentId": "0x" + "78" * 32, "state": "FINAL", "reason": "the block is finalized"})
    lg.append(
        "fill",
        {
            "intentId": "0x" + "78" * 32,
            "kind": "swap",
            "txHash": "0x" + "9a" * 32,
            "amountIn": 3_000_000,
            "amountOut": 37_174_431_212_009_811_011,
            "verdict": "CONFIRMED",
        },
    )
    # keys outside the Basic Multilingual Plane sort differently by code point and by UTF-16 code unit; control
    # characters and U+2028 must be escaped the same way by both writers
    lg.append(
        "view",
        {"\uff01": "fullwidth", "\U0001f600": "emoji key", "a": "ascii", "\u03a9": "omega",
         "text": "tab\tbell\x07 line\u2028sep </script> \u00e9", "evidence": ["\U0001f4c8 chart"]},
    )  # fmt: skip
    first = next_range(list(lg), [])
    assert first is not None
    anchored = [Anchored(0, first.root, first.from_record, first.to_record, "0x" + "00" * 32, "0x" + "bc" * 32, 101)]
    lg.append("anchor", {"index": 0, "root": first.root, "fromRecord": first.from_record, "toRecord": first.to_record})
    lg.append("settlement", {"decisionId": 7, "outcome": {"won": True, "brierBps": 1_600}, "txHash": "0x" + "de" * 32})
    lg.append("void", {"voids": 3, "reason": "the ruling named the wrong snapshot"})
    second = next_range(list(lg), anchored)
    assert second is not None
    anchored.append(Anchored(1, second.root, second.from_record, second.to_record, first.root, "0x" + "ce" * 32, 102))
    return lg, anchored


def render() -> dict[str, str]:
    """The fixture's files, name to text."""
    tmp = Path(tempfile.mkdtemp(prefix="daruma-ledger-"))
    try:
        lg, anchored = build(tmp / "record")
        entries = list(lg)
        v = verify(entries, Signer(KEY).public_key)
        assert v.ok, v.problems
        record = "".join(f.read_text(encoding="utf-8") for f in lg.files())
        lg.close()
        expected = {
            "head": v.head,
            "count": v.count,
            "publicKey": Signer(KEY).public_key,
            "files": [f.name for f in lg.files()],
            "anchored": [
                {
                    "index": a.index,
                    "root": a.root,
                    "fromRecord": a.from_record,
                    "toRecord": a.to_record,
                    "prevRoot": a.prev_root,
                }
                for a in anchored
            ],
        }
        return {"record.jsonl": record, "expected.json": json.dumps(expected, indent=1) + "\n"}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for name, text in render().items():
        (OUT / name).write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
