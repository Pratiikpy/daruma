"""The recorder's link checks, and the bridge that carries the transaction engine's events into the record: every
intent state change and fill exactly once, resumable after a restart, a reorged fill withdrawn by a void, a fill's
kind taken from the approval the record already holds."""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from eth_hash.auto import keccak

from daruma_core.kernel.approval import Signer as ApprovalSigner
from daruma_core.kernel.approval import approve
from daruma_core.kernel.kernel import facts_hash, rule
from daruma_core.ledger.bridge import Bridge, GatewayEvent, intent_id_for
from daruma_core.ledger.chain import Ledger, Signer, verify_directory
from daruma_core.ledger.recorder import Recorder, RecordError
from kbuild import facts, proposal

KEY = bytes(range(32))
APPROVAL_KEY = bytes(range(32, 64))
TX = "0x" + "ab" * 32
BLOCK = "0x" + "cd" * 32


@pytest.fixture
def ledger(tmp_path: Path) -> Iterator[Ledger]:
    lg = Ledger(tmp_path / "record", Signer(KEY))
    lg.genesis(chain_id=177, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    yield lg
    lg.close()


def _approved(lg: Ledger) -> tuple[Recorder, str, int]:
    rec = Recorder(lg)
    p = proposal()
    f = facts(p)
    snap = rec.snapshot(f, facts_hash(f))
    r = rule(p, f)
    ruled = rec.ruling(r, snap.seq)
    trade = {
        "pool": "0x" + "44" * 20,
        "buy": True,
        "amountIn": 3_000_000,
        "minOut": 1,
        "deadline": 1_900_000_000,
        "decisionId": 0,
    }
    signer = ApprovalSigner(177, "0x" + "11" * 20, "0x" + "33" * 20)
    a = approve({"kind": "swap", "trade": trade}, signer, 10**17, 1_900_000_000, APPROVAL_KEY, r.ruling_id)
    rec.approval(a, ruled.seq)
    return rec, a.approval_id, ruled.seq


def test_the_engines_intent_id_is_recomputed_from_the_approval() -> None:
    approval_id = "0x" + "12" * 32
    expected = "0x" + keccak(bytes.fromhex("000000b1") + bytes.fromhex("12" * 32)).hex()
    assert intent_id_for(177, approval_id) == expected


def test_each_writer_checks_what_it_links_to(ledger: Ledger) -> None:
    rec, _, ruled = _approved(ledger)
    p = proposal()
    f = facts(p)
    r = rule(p, f)
    with pytest.raises(RecordError, match="is not a snapshot"):
        rec.ruling(r, ruled)
    with pytest.raises(RecordError, match="rulingId"):
        rec.decision(
            decision_id=1,
            note={},
            salt="0x" + "00" * 32,
            text="",
            commit_hash="0x" + "00" * 32,
            execution_hash="0x" + "00" * 32,
            ruling_seq=ruled,
            ruling_id="0x" + "ff" * 32,
        )
    for bad in ("0x" + "ZZ" * 32, "0x1234", TX.upper().replace("0X", "0x")):
        with pytest.raises(RecordError):
            rec.fill(
                intent_id="x",
                kind="swap",
                tx_hash=bad,
                block_hash=BLOCK,
                amount_in=1,
                amount_out=1,
                verdict="CONFIRMED",
                sources={},
                gateway_seq=1,
            )
    with pytest.raises(RecordError, match="verdict"):
        rec.fill(
            intent_id="x",
            kind="swap",
            tx_hash=TX,
            block_hash=BLOCK,
            amount_in=1,
            amount_out=1,
            verdict="FINE",
            sources={},
            gateway_seq=1,
        )
    with pytest.raises(RecordError, match="no fill"):
        rec.fill(
            intent_id="x",
            kind="commit",
            tx_hash=TX,
            block_hash=BLOCK,
            amount_in=1,
            amount_out=1,
            verdict="CONFIRMED",
            sources={},
            gateway_seq=1,
        )
    v = rec.view(
        source="model",
        asset="WHSK",
        direction="up",
        confidence_bps=6_000,
        horizon_s=3_600,
        evidence=["snapshot:1"],
        abstain=False,
        prompt_hash="aa" * 32,
        response_hash="bb" * 32,
    )
    plan = rec.plan(plan_hash="cc" * 32, steps=[{"amountIn": 3_000_000}], views=[v.seq])
    assert plan.kind == "plan"
    with pytest.raises(RecordError, match="is not a view"):
        rec.plan(plan_hash="cc" * 32, steps=[], views=[ruled])


def _events(approval_id: str) -> list[GatewayEvent]:
    intent = intent_id_for(177, approval_id)
    fill = {"intent_id": intent, "tx_hash": TX, "block_hash": BLOCK, "amount_in": "3000000",
            "amount_out": "37174431212009811011", "sources_json": json.dumps({"traded": None}),
            "verdict": "CONFIRMED"}  # fmt: skip
    return [
        GatewayEvent(1, "intent.state", json.dumps({"intentId": intent, "from": None, "to": "PLANNED", "reason": "x"})),
        GatewayEvent(2, "attempt.signed", "{}"),
        GatewayEvent(
            3,
            "intent.state",
            json.dumps(
                {
                    "intentId": intent,
                    "from": "BROADCAST",
                    "to": "INCLUDED",
                    "reason": "included",
                    "evidence": {"txHash": TX},
                }
            ),
        ),
        GatewayEvent(4, "fill", json.dumps(fill)),
        GatewayEvent(5, "fill.orphaned", json.dumps({"intentId": intent})),
        GatewayEvent(6, "fill", json.dumps({**fill, "block_hash": "0x" + "ef" * 32})),
    ]


def test_the_bridge_carries_each_event_once_and_resumes_after_a_restart(ledger: Ledger) -> None:
    _, approval_id, _ = _approved(ledger)
    events = _events(approval_id)
    bridge = Bridge(ledger, 177)
    assert bridge.carry(events[:4]) == 3
    assert bridge.carry(events[:4]) == 0, "nothing twice"
    start = ledger.count()
    ledger.close()
    again = Ledger(ledger.dir, Signer(KEY))
    resumed = Bridge(again, 177)
    assert resumed.last_seq == 4
    assert resumed.carry(events) == 2
    kinds = [again.kind_of(s) for s in range(start, again.count())]
    assert kinds == ["void", "fill"]
    assert again.body_of(start)["voids"] == str(start - 1), "the reorged fill is withdrawn, not edited"
    refill = again.body_of(start + 1)
    assert refill["kind"] == "swap" and refill["blockHash"] == "0x" + "ef" * 32, "booked again from the new block"
    assert verify_directory(again.dir, Signer(KEY).public_key).ok
    again.close()


def test_a_fill_no_recorded_approval_became_is_refused(ledger: Ledger) -> None:
    events = _events("0x" + "99" * 32)
    with pytest.raises(ValueError, match="no approval in the record"):
        Bridge(ledger, 177).carry(events)
