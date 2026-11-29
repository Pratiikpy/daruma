"""Write ``app/test/fixture/chat/``: a record the core writes, for the app's "why" answers and its activity trace.

The rulings are the kernel's own (``kernel.rule`` on the kernel tests' facts), so every gate's verdict, the binding
gate and its reason are exactly what the agent would record: one buy refused by gate 8 (cooling down after a trade),
then one approved and traded, with its decision, the engine's states, the fill and the settlement. A fixed test key (it
signs nothing anywhere else) and a fixed clock. ``tests/test_chat_fixture.py`` requires the files to be what this
script writes.

    uv run python scripts/chat_fixture.py
"""

from __future__ import annotations

import dataclasses
import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))

import kbuild as k  # noqa: E402  (the kernel tests' facts, on purpose)
from daruma_core.kernel.kernel import facts_hash, rule  # noqa: E402
from daruma_core.ledger.chain import Ledger, Signer, verify  # noqa: E402
from daruma_core.ledger.recorder import Recorder  # noqa: E402

OUT = ROOT.parent / "app" / "test" / "fixture" / "chat"
KEY = bytes(range(140, 172))
TIMES = [f"2026-11-29T10:{m:02d}:00Z" for m in range(0, 40)]


def build(directory: Path) -> Ledger:
    it = iter(TIMES)
    lg = Ledger(directory, Signer(KEY), lambda: next(it))
    lg.genesis(chain_id=177, vault=k.VAULT, book="0x" + "22" * 20, policy_hash="ab" * 32)
    rec = Recorder(lg)

    # a buy one minute after the last trade, inside the ten-minute cooldown: gate 8 refuses it
    cooling = k.facts(k.proposal(amount_in=10 * k.USD), vault=k.vault(last_trade_at=k.NOW - 60))
    refused = rule(k.proposal(amount_in=10 * k.USD, reason="the pool is 1.1% under the world price"), cooling)
    assert refused.approved_amount_in == 0 and refused.binding_gate == 8, refused
    snap = rec.snapshot(cooling, facts_hash(cooling))
    rec.ruling(dataclasses.replace(refused, facts_hash=facts_hash(cooling)), snap.seq)

    # the same buy once the cooldown has passed: every gate passes and it trades
    ready = k.facts(k.proposal(amount_in=10 * k.USD))
    approved = rule(k.proposal(amount_in=10 * k.USD, reason="the pool is 1.1% under the world price"), ready)
    assert approved.approved_amount_in == 10 * k.USD, approved
    snap2 = rec.snapshot(ready, facts_hash(ready))
    ruling2 = rec.ruling(dataclasses.replace(approved, facts_hash=facts_hash(ready)), snap2.seq)
    rec.decision(
        decision_id=7,
        note={
            "pool": k.POOL,
            "above": True,
            "levelTick": k.TICK + 100,
            "probBps": 6_200,
            "horizon": k.NOW + 86_400,
            "trade": True,
        },
        salt="0x" + "5a" * 32,
        text="Buy: the pool is 1.1% under the world price; 62% that it closes the gap within a day.",
        commit_hash="0x" + "56" * 32,
        execution_hash="0x" + "57" * 32,
        ruling_seq=ruling2.seq,
        ruling_id=approved.ruling_id,
    )
    intent = "0x" + "78" * 32
    for i, (prev, state) in enumerate([(None, "PLANNED"), ("PLANNED", "BROADCAST"), ("BROADCAST", "INCLUDED"),
                                       ("INCLUDED", "FINAL")]):  # fmt: skip
        rec.intent(intent_id=intent, state=state, previous=prev, reason="", evidence={}, gateway_seq=i + 1)
    rec.fill(
        intent_id=intent,
        kind="swap",
        tx_hash="0x" + "9a" * 32,
        block_hash="0x" + "9b" * 32,
        amount_in=10 * k.USD,
        amount_out=k.qty_worth(10),
        verdict="CONFIRMED",
        sources={"receipt": True, "events": True, "balances": True},
        gateway_seq=5,
    )
    rec.settlement(decision_id=7, outcome={"won": True, "brierBps": 1_444}, tx_hash="0x" + "de" * 32)
    return lg


def render() -> dict[str, str]:
    """The fixture's files, name to text."""
    tmp = Path(tempfile.mkdtemp(prefix="daruma-chat-"))
    try:
        lg = build(tmp / "record")
        v = verify(list(lg), Signer(KEY).public_key)
        assert v.ok, v.problems
        files = {f"record/{f.name}": f.read_text(encoding="utf-8") for f in lg.files()}
        lg.close()
        expected = {"head": v.head, "count": v.count, "publicKey": Signer(KEY).public_key}
        return {**files, "expected.json": json.dumps(expected, indent=1) + "\n"}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    for name, text in render().items():
        path = OUT / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
