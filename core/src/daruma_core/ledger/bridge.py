"""The transaction engine's events, carried into the record.

The gateway keeps its own journal (``gateway/src/engine/journal.ts``) and streams every event with a sequence number
(``GET /v1/events``). The record takes three kinds from it: each intent's state changes, each fill, and each fill
orphaned by a reorg (recorded as a ``void`` of that fill, never an edit). Each entry keeps the gateway's sequence
number, so the bridge resumes after the last one the record holds and never records an event twice.

An intent is linked to its approval in the record by its id: the engine names an intent
``keccak256(chainId as 4 bytes || approvalId)`` (``engine.ts`` ``submit``), which the bridge recomputes for every
approval the record holds, so the kind of a fill comes from the approval the ledger already signed.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from eth_hash.auto import keccak

from daruma_core.ledger.chain import Ledger
from daruma_core.ledger.recorder import Recorder

CARRIED = frozenset({"intent.state", "fill", "fill.orphaned"})


@dataclass(frozen=True)
class GatewayEvent:
    """One row of the gateway's event stream."""

    seq: int
    type: str
    payload: str


def intent_id_for(chain_id: int, approval_id: str) -> str:
    """The engine's id for the intent an approval becomes."""
    return "0x" + keccak(chain_id.to_bytes(4, "big") + bytes.fromhex(approval_id[2:])).hex()


class Bridge:
    """Carries the engine's events into one record, idempotently."""

    def __init__(self, ledger: Ledger, chain_id: int) -> None:
        self.ledger = ledger
        self.recorder = Recorder(ledger)
        self.chain_id = chain_id
        self.last_seq = 0
        self.kinds: dict[str, str] = {}
        self.fills: dict[str, int] = {}
        for seq in range(ledger.count()):
            self._learn(seq)

    def _learn(self, seq: int) -> None:
        kind, body = self.ledger.kind_of(seq), self.ledger.body_of(seq)
        if kind == "approval":
            self.kinds[intent_id_for(self.chain_id, str(body["approvalId"]))] = str(body["terms"]["kind"])
        if "gatewaySeq" in body:
            self.last_seq = max(self.last_seq, int(body["gatewaySeq"]))
        if kind == "fill":
            self.fills[str(body["intentId"])] = seq
        if kind == "void" and int(body["voids"]) in self.fills.values():
            self.fills = {k: v for k, v in self.fills.items() if v != int(body["voids"])}

    def carry(self, events: Iterable[GatewayEvent]) -> int:
        """Record every carried event after the last one recorded; returns how many entries were written."""
        written = 0
        for ev in sorted(events, key=lambda e: e.seq):
            if ev.seq <= self.last_seq or ev.type not in CARRIED:
                continue
            p: dict[str, Any] = json.loads(ev.payload)
            if ev.type == "intent.state":
                entry = self.recorder.intent(
                    intent_id=str(p["intentId"]), state=str(p["to"]), previous=p.get("from"),
                    reason=str(p.get("reason") or ""), evidence=p.get("evidence") or {}, gateway_seq=ev.seq,
                )  # fmt: skip
            elif ev.type == "fill":
                intent = str(p["intent_id"])
                kind = self.kinds.get(intent)
                if kind is None:
                    raise ValueError(f"a fill for intent {intent}, which no approval in the record became")
                entry = self.recorder.fill(
                    intent_id=intent, kind=kind, tx_hash=str(p["tx_hash"]), block_hash=str(p["block_hash"]),
                    amount_in=int(p["amount_in"]), amount_out=int(p["amount_out"]), verdict=str(p["verdict"]),
                    sources=json.loads(p["sources_json"]), gateway_seq=ev.seq,
                )  # fmt: skip
            else:
                intent = str(p["intentId"])
                if intent not in self.fills:
                    self.last_seq = ev.seq
                    continue
                entry = self.ledger.append(
                    "void", {"voids": self.fills[intent], "reason": "reorg: the fill's block left the chain",
                             "gatewaySeq": ev.seq},
                )  # fmt: skip
            self._learn(entry.seq)
            self.last_seq = max(self.last_seq, ev.seq)
            written += 1
        return written
