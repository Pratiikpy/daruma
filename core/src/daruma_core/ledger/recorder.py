"""What goes into the record, one function per kind, so every writer writes the same shape (PRD V1: every snapshot
used, view, plan, ruling, approval, transaction and outcome, refusals included).

A refusal is a ruling that approves nothing: it is written like any other, before anything else happens, so the
record of what the agent turned down is as complete as the record of what it did. Each writer checks what it links
to, through the ledger's index (no rescan): a ruling names its snapshot and the facts hash must match; an approval
and a decision name a ruling with the same id; a fill names a real transaction.
"""

from __future__ import annotations

import re
from typing import Any

from daruma_core.hashing import content_hash
from daruma_core.kernel.approval import Approval
from daruma_core.kernel.arb import ArbFacts, ArbRuling, arb_facts_hash, arb_facts_plain
from daruma_core.kernel.kernel import facts_plain
from daruma_core.kernel.types import Facts, Ruling
from daruma_core.ledger.anchors import Anchored
from daruma_core.ledger.chain import Entry, Ledger

_TX = re.compile(r"0x[0-9a-f]{64}")
VERDICTS = frozenset({"CONFIRMED", "UNCORROBORATED", "DISAGREED"})


class RecordError(ValueError):
    """A write that would put an inconsistent entry in the record."""


class Recorder:
    """The agent's writes to its ledger."""

    def __init__(self, ledger: Ledger) -> None:
        self.ledger = ledger
        self._last_failure: int | None = None

    def _expect(self, seq: int, kind: str, field: str, value: Any) -> None:
        if not 0 <= seq < self.ledger.count() or self.ledger.kind_of(seq) != kind:
            raise RecordError(f"entry {seq} is not a {kind}")
        if self.ledger.body_of(seq).get(field) != value:
            raise RecordError(f"entry {seq}'s {field} is not {value!r}")

    def view(self, *, source: str, asset: str, direction: str, confidence_bps: int, horizon_s: int,
             evidence: list[str], abstain: bool, prompt_hash: str, response_hash: str) -> Entry:  # fmt: skip
        """A model's view, with the evidence it cited and the hashes of what it was asked and what it said."""
        return self.ledger.append(
            "view",
            {"source": source, "asset": asset, "direction": direction, "confidenceBps": confidence_bps,
             "horizonS": horizon_s, "evidence": evidence, "abstain": abstain, "promptHash": prompt_hash,
             "responseHash": response_hash},
        )  # fmt: skip

    def plan(self, *, plan_hash: str, steps: list[dict[str, Any]], views: list[int]) -> Entry:
        """A compiled plan, exact amounts, with the views it came from."""
        for seq in views:
            if self.ledger.kind_of(seq) != "view":
                raise RecordError(f"entry {seq} is not a view")
        return self.ledger.append("plan", {"planHash": plan_hash, "steps": steps, "views": views})

    def snapshot(self, facts: Facts, facts_hash: str) -> Entry:
        """The facts a ruling was made on, whole, with the hash the ruling names."""
        return self.ledger.append("snapshot", {"factsHash": facts_hash, "facts": facts_plain(facts)})

    def reference(self, snap: dict[str, Any], snap_hash: str) -> Entry:
        """A world-reference snapshot: every book the fused price came from, which a visitor recomputes it from."""
        if content_hash(snap) != snap_hash:
            raise RecordError("the snapshot does not hash to the hash it is recorded under")
        return self.ledger.append("reference", {"referenceHash": snap_hash, "reference": snap})

    def safety(self, verdict: dict[str, Any], certified: bool, why: str) -> Entry:
        """A token safety verdict (PRD P11) as the kernel took it: the gateway's evidence, and whether it certified."""
        if "forkBlock" not in verdict or "vectors" not in verdict:
            raise RecordError("a safety verdict carries its fork block and every vector")
        return self.ledger.append("safety", {"verdict": verdict, "certified": certified, "why": why})

    def ruling(self, r: Ruling, snapshot_seq: int) -> Entry:
        self._expect(snapshot_seq, "snapshot", "factsHash", r.facts_hash)
        return self.ledger.append(
            "ruling",
            {"rulingId": r.ruling_id, "snapshot": snapshot_seq, "proposal": r.proposal, "verdicts": r.verdicts,
             "approvedAmountIn": r.approved_amount_in, "bindingGate": r.binding_gate,
             "bindingReason": r.binding_reason, "refused": not r.approved},
        )  # fmt: skip

    def arb_facts(self, facts: ArbFacts) -> Entry:
        """What an arbitrage's ruling read, whole, so it can be ruled again (AR4)."""
        return self.ledger.append("arbFacts", {"factsHash": arb_facts_hash(facts), "facts": arb_facts_plain(facts)})

    def arb_ruling(self, r: ArbRuling, facts_seq: int) -> Entry:
        self._expect(facts_seq, "arbFacts", "factsHash", r.facts_hash)
        return self.ledger.append("arbRuling", {"facts": facts_seq, **r.plain()})

    def arb_result(self, *, intent_id: str, tx_hash: str, block_hash: str, amount_in: int, asset_amount: int,
                   profit: int, approval_seq: int) -> Entry:  # fmt: skip
        """An arbitrage as the chain shows it: its ``Arbitraged`` event, read from the receipt."""
        self._expect_approval(approval_seq)
        return self.ledger.append(
            "arbResult",
            {"intentId": intent_id, "state": "done", "txHash": tx_hash, "blockHash": block_hash,
             "amountIn": amount_in, "assetAmount": asset_amount, "profit": profit, "approval": approval_seq},
        )  # fmt: skip

    def arb_failed(self, *, intent_id: str, state: str, reason: str, tx_hash: str | None, at: int,
                   approval_seq: int) -> Entry:  # fmt: skip
        """An approved arbitrage that did not complete: reverted on chain, refused, or expired unsent. ``at`` (unix
        seconds) starts the kernel's cooldown."""
        self._expect_approval(approval_seq)
        entry = self.ledger.append(
            "arbResult",
            {"intentId": intent_id, "state": state, "reason": reason, "txHash": tx_hash or "", "at": at,
             "profit": 0, "approval": approval_seq},
        )  # fmt: skip
        self._last_failure = max(at, self._last_failure or 0)
        return entry

    def last_arb_failure(self) -> int:
        """When the newest failed arbitrage in the record failed (unix seconds), or 0. Read from the record once, then
        kept as this recorder writes failures."""
        if self._last_failure is None:
            self._last_failure = 0
            for seq in range(self.ledger.count() - 1, -1, -1):
                if self.ledger.kind_of(seq) == "arbResult":
                    body = self.ledger.body_of(seq)
                    if body.get("state") != "done":
                        self._last_failure = int(body["at"])
                        break
        return self._last_failure

    def _expect_approval(self, seq: int) -> None:
        if not 0 <= seq < self.ledger.count() or self.ledger.kind_of(seq) != "approval":
            raise RecordError(f"entry {seq} is not an approval")

    def approval(self, a: Approval, ruling_seq: int) -> Entry:
        """An approval and the entry that authorised it: the agent's ruling, an arbitrage ruling, or the owner's signed
        rule (HUMAN 14), whose id the approval carries as its ruling id."""
        kind = self.ledger.kind_of(ruling_seq) if 0 <= ruling_seq < self.ledger.count() else ""
        if kind == "rule":
            self._expect(ruling_seq, "rule", "ruleId", a.ruling_id)
        else:
            self._expect(ruling_seq, "arbRuling" if kind == "arbRuling" else "ruling", "rulingId", a.ruling_id)
        return self.ledger.append(
            "approval",
            {"approvalId": a.approval_id, "ruling": ruling_seq, "rulingId": a.ruling_id, "signer": a.signer,
             "terms": a.terms, "feeCeilingWei": a.fee_ceiling_wei, "deadlineUnix": a.deadline_unix},
        )  # fmt: skip

    def decision(self, *, decision_id: int, note: dict[str, Any], salt: str, text: str, commit_hash: str,
                 execution_hash: str, ruling_seq: int, ruling_id: str) -> Entry:  # fmt: skip
        """A decision as committed to the book: what will be revealed, and what it commits the vault to."""
        self._expect(ruling_seq, "ruling", "rulingId", ruling_id)
        return self.ledger.append(
            "decision",
            {"decisionId": decision_id, "note": note, "salt": salt, "text": text, "commitHash": commit_hash,
             "executionHash": execution_hash, "ruling": ruling_seq},
        )  # fmt: skip

    def intent(self, *, intent_id: str, state: str, previous: str | None, reason: str, evidence: dict[str, Any],
               gateway_seq: int) -> Entry:  # fmt: skip
        """One state change of the transaction engine for an approved call, as its event stream reported it."""
        return self.ledger.append(
            "intent",
            {"intentId": intent_id, "from": previous, "state": state, "reason": reason, "evidence": evidence,
             "gatewaySeq": gateway_seq},
        )  # fmt: skip

    def fill(self, *, intent_id: str, kind: str, tx_hash: str, block_hash: str, amount_in: int, amount_out: int,
             verdict: str, sources: dict[str, Any], gateway_seq: int) -> Entry:  # fmt: skip
        """A fill, from the engine's three-record reconciliation; a DISAGREED one is recorded too, as what happened."""
        if _TX.fullmatch(tx_hash) is None or _TX.fullmatch(block_hash) is None:
            raise RecordError("a fill carries the hashes of the transaction and the block that made it")
        if verdict not in VERDICTS:
            raise RecordError(f"no fill verdict {verdict!r}")
        if kind not in {"swap", "stopOut", "ruleFill"}:
            raise RecordError(f"a {kind} has no fill")
        return self.ledger.append(
            "fill",
            {"intentId": intent_id, "kind": kind, "txHash": tx_hash, "blockHash": block_hash, "amountIn": amount_in,
             "amountOut": amount_out, "verdict": verdict, "sources": sources, "gatewaySeq": gateway_seq},
        )  # fmt: skip

    def markout(self, b: dict[str, Any]) -> Entry:
        """A fill's markouts (E3a, ``analysis/markout.py``): the fill they mark must be in the record, as that fill."""
        self._expect(int(b["fill"]), "fill", "intentId", b["intentId"])
        return self.ledger.append("markout", b)

    def settlement(self, *, decision_id: int, outcome: dict[str, Any], tx_hash: str) -> Entry:
        """A decision settled on chain at its horizon, as the book's ``Settled`` event states it."""
        if _TX.fullmatch(tx_hash) is None:
            raise RecordError("a settlement carries the hash of its transaction")
        return self.ledger.append("settlement", {"decisionId": decision_id, "outcome": outcome, "txHash": tx_hash})

    def anchor(self, a: Anchored) -> Entry:
        """A range the book holds, recorded once its block is final (``read_anchors`` up to the finalized block)."""
        return self.ledger.append(
            "anchor",
            {"index": a.index, "root": a.root, "fromRecord": a.from_record, "toRecord": a.to_record,
             "prevRoot": a.prev_root, "txHash": a.tx_hash, "block": a.block_number},
        )  # fmt: skip
