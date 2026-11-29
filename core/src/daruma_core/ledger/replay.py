"""Replay the record (PRD W5): every ruling in a window ruled again from the snapshot it names, and the result compared
with what was recorded, byte for byte.

The record holds each snapshot's facts whole (``Recorder.snapshot``) in the canonical form (``hashing.py``: integers
as decimal strings, decimals as written, enums by value, records as objects). ``facts_from_plain`` reads that form back
into the kernel's types, so the facts the kernel rules on in a replay are exactly the facts it ruled on then; the
snapshot's hash is checked first, so a snapshot altered after the fact fails before any ruling is compared.
"""

from __future__ import annotations

import dataclasses
import types
import typing
from dataclasses import dataclass, field
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any, get_args, get_origin, get_type_hints

from daruma_core.hashing import canonical_json, content_hash
from daruma_core.kernel.arb import ArbFacts, ArbPolicy, arb_terms, rule_arb
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import Facts, Proposal, Ruling
from daruma_core.ledger.chain import Entry, read_record
from daruma_core.risk.calibration import Prediction


class ReplayError(ValueError):
    pass


def _decode(tp: Any, value: Any) -> Any:
    origin = get_origin(tp)
    if tp is Any:
        return value
    if origin in (typing.Union, types.UnionType):
        options = get_args(tp)
        if value is None and type(None) in options:
            return None
        errors = []
        for option in (o for o in options if o is not type(None)):
            try:
                return _decode(option, value)
            except (TypeError, ValueError, KeyError) as error:
                errors.append(str(error))
        raise ReplayError(f"{value!r} fits none of {options}: {errors}")
    if origin in (tuple, list):
        args = get_args(tp)
        items = [_decode(args[0] if args else Any, v) for v in value]
        return tuple(items) if origin is tuple else items
    if origin is dict:
        return dict(value)
    if isinstance(tp, type) and dataclasses.is_dataclass(tp):
        return _dataclass(tp, value)
    if isinstance(tp, type) and issubclass(tp, Enum):
        return tp(value)
    if tp is bool:
        if not isinstance(value, bool):
            raise ReplayError(f"{value!r} is not a boolean")
        return value
    if tp is int:
        if isinstance(value, bool) or not isinstance(value, str):
            raise ReplayError(f"{value!r} is not a canonical integer")
        return int(value)
    if tp is Decimal:
        return Decimal(value)
    if tp is str:
        if not isinstance(value, str):
            raise ReplayError(f"{value!r} is not text")
        return value
    raise ReplayError(f"no decoding for {tp}")


def _dataclass(cls: type, data: dict[str, Any]) -> Any:
    hints = get_type_hints(cls)
    kwargs = {f.name: _decode(hints[f.name], data[f.name]) for f in dataclasses.fields(cls) if f.name in data}
    return cls(**kwargs)


def facts_from_plain(plain: dict[str, Any]) -> Facts:
    """The kernel's facts from their recorded form (the inverse of ``kernel.facts_plain``)."""
    rest = {k: v for k, v in plain.items() if k != "predictions"}
    rest["predictions"] = []
    facts: Facts = _dataclass(Facts, rest)
    # the stated probabilities are floats in the calibration code, recorded by their exact ``repr``
    predictions = tuple(Prediction(float(c), bool(ok)) for c, ok in plain["predictions"])
    return dataclasses.replace(facts, predictions=predictions)


@dataclass
class Report:
    rulings: int = 0
    reproduced: int = 0
    approvals: int = 0
    """Arbitrage approvals checked against the ruling and facts they name."""
    differences: list[dict[str, Any]] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.rulings == self.reproduced and not self.differences


def ruling_body(r: Ruling, snapshot_seq: int) -> dict[str, Any]:
    """What ``Recorder.ruling`` writes for a ruling: the bytes a replay must reproduce."""
    return {"rulingId": r.ruling_id, "snapshot": snapshot_seq, "proposal": r.proposal, "verdicts": r.verdicts,
            "approvedAmountIn": r.approved_amount_in, "bindingGate": r.binding_gate,
            "bindingReason": r.binding_reason, "refused": not r.approved}  # fmt: skip


def replay(entries: list[Entry], since: str = "", until: str = "~", seq: int | None = None) -> Report:
    """Every ruling recorded at or after ``since`` and before ``until`` (UTC ``YYYY-MM-DDTHH:MM:SSZ``, compared as
    text; ``until`` itself is outside), or the one ruling at entry ``seq``, ruled again from its snapshot. ``entries``
    is the whole record in order."""
    report = Report()
    only = seq
    by_seq = {e.seq: e for e in entries}
    for e in entries:
        seq = e.seq
        if not (since <= e.at < until) or (only is not None and e.seq != only):
            continue
        if e.kind == "approval" and _names_arb_ruling(e, by_seq):
            report.approvals += 1
            bad = _check_arb_approval(e, by_seq)
            if bad is not None:
                report.differences.append({"seq": seq, **bad})
            continue
        if e.kind == "arbRuling":
            report.rulings += 1
            why = _replay_arb(e, by_seq)
            if why is None:
                report.reproduced += 1
            else:
                report.differences.append({"seq": seq, **why})
            continue
        if e.kind != "ruling":
            continue
        report.rulings += 1
        recorded = e.body
        snap = by_seq.get(int(recorded["snapshot"]))
        if snap is None or snap.kind != "snapshot":
            report.differences.append({"seq": seq, "why": f"entry {recorded['snapshot']} is not a snapshot"})
            continue
        if content_hash(snap.body["facts"]) != snap.body["factsHash"]:
            report.differences.append({"seq": seq, "why": f"snapshot {snap.seq} does not hash to its factsHash"})
            continue
        try:
            facts = facts_from_plain(snap.body["facts"])
            proposal = _dataclass(Proposal, recorded["proposal"])
            again = rule(proposal, facts)
        except (ReplayError, KeyError, TypeError, ValueError) as error:
            report.differences.append({"seq": seq, "why": f"could not be ruled again: {error}"})
            continue
        if canonical_json(ruling_body(again, snap.seq)) != canonical_json(recorded):
            report.differences.append({"seq": seq, "why": "the ruling made again differs from the one recorded",
                                       "recorded": recorded.get("rulingId"), "again": again.ruling_id})  # fmt: skip
            continue
        report.reproduced += 1
    return report


def _names_arb_ruling(e: Entry, by_seq: dict[int, Entry]) -> bool:
    ruling = by_seq.get(int(e.body.get("ruling", -1)))
    return ruling is not None and ruling.kind == "arbRuling"


def _check_arb_approval(e: Entry, by_seq: dict[int, Entry]) -> dict[str, Any] | None:
    """An arbitrage's approval must name a ruling that approved it, carry that ruling's fee ceiling, and hold exactly
    the terms its facts give (review M3): a refused plan with an approval, or altered terms, fails here."""
    a = e.body
    ruling = by_seq[int(a["ruling"])].body
    if ruling.get("approved") is not True:
        return {"why": "an approval names an arbitrage the kernel refused"}
    if a.get("rulingId") != ruling.get("rulingId"):
        return {"why": "the approval's ruling id is not its ruling's"}
    if str(a.get("feeCeilingWei")) != str(ruling.get("feeCeilingWei")):
        return {"why": "the approval's fee ceiling is not the one its ruling set"}
    facts_entry = by_seq.get(int(ruling["facts"]))
    if facts_entry is None or facts_entry.kind != "arbFacts":
        return {"why": "the approval's ruling names no arbitrage facts"}
    try:
        facts = _dataclass(ArbFacts, facts_entry.body["facts"])
        expected = arb_terms(facts, int(a["deadlineUnix"]))
    except (ReplayError, KeyError, TypeError, ValueError) as error:
        return {"why": f"the approval's terms could not be rebuilt: {error}"}
    if canonical_json(expected) != canonical_json(a.get("terms")):
        return {"why": "the approval's terms are not the ones its facts give"}
    return None


def _replay_arb(e: Entry, by_seq: dict[int, Entry]) -> dict[str, Any] | None:
    """An arbitrage's ruling made again from the facts it names, under the policy it records; None when it matches."""
    recorded = e.body
    facts_entry = by_seq.get(int(recorded["facts"]))
    if facts_entry is None or facts_entry.kind != "arbFacts":
        return {"why": f"entry {recorded['facts']} is not an arbitrage's facts"}
    if content_hash(facts_entry.body["facts"]) != facts_entry.body["factsHash"]:
        return {"why": f"facts {facts_entry.seq} do not hash to their factsHash"}
    try:
        facts = _dataclass(ArbFacts, facts_entry.body["facts"])
        policy = _dataclass(ArbPolicy, recorded["policy"])
        if policy != ArbPolicy():
            # a ruling under looser limits would reproduce under them; only the published policy counts (review M3)
            return {"why": "the arbitrage was ruled under a policy other than the published one"}
        again = rule_arb(facts, policy)
    except (ReplayError, KeyError, TypeError, ValueError) as error:
        return {"why": f"could not be ruled again: {error}"}
    if canonical_json({"facts": facts_entry.seq, **again.plain()}) != canonical_json(recorded):
        return {"why": "the arbitrage's ruling made again differs from the one recorded",
                "recorded": recorded.get("rulingId"), "again": again.ruling_id}  # fmt: skip
    return None


def replay_directory(directory: Path, since: str = "", until: str = "~", seq: int | None = None) -> Report:
    """Replay a record on disk, read only; a record whose lines cannot all be read is refused, not replayed in part."""
    entries, problems = read_record(directory)
    if problems:
        raise ReplayError(f"the record has unreadable lines: {problems[:3]}")
    return replay(entries, since, until, seq)
