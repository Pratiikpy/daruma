"""An append-only, hash-chained ledger of every strategy variant ever evaluated.

WHY THIS FILE IS LOAD-BEARING
=============================

The Deflated Sharpe Ratio takes the number of trials as an **input**. So does
Minimum Backtest Length. Undercount it and every downstream number is a lie, in the
flattering direction, and the lie is invisible in the output::

    n_trials =   1  ->  the Sharpe you must beat is  0.000
    n_trials =  50  ->  0.985 annual   (at V[SR]=0.25)
    n_trials = 200  ->  1.383 annual
    n_trials = 1000 ->  1.720 annual

Nothing in the returns series records which of those is true. The number comes from
a human's memory of how much searching they did, and human memory of that is
systematically low: the sweeps that failed, the ones abandoned halfway, the
"quick look" that was never written down, and the reruns after a bug fix all
disappear. Bailey, Borwein, López de Prado & Zhu name it directly — *"Hiding trials
will lead to an underestimation of the overfit"* — and call the file-drawer problem
fatal to PBO as well.

So the trial count must be a ``COUNT`` over a record, not a recollection.

HOW UNDERCOUNTING IS MADE STRUCTURALLY HARD
===========================================

Six mechanisms, each closing a specific route to a low N:

1. **Reserve before evaluate.** :meth:`TrialLedger.trial` writes the record when the
   trial *starts*. A trial that crashes, times out, or is killed is already on the
   ledger. You cannot decide after seeing the result whether it counted.
2. **Exceptions still finalise.** The context manager records ``status="failed"``
   with the exception type and re-raises. A trial that blew up still looked at the
   data.
3. **A trial that never reports a result is ``"abandoned"``, and still counts.**
   Silence is not absence.
4. **The DSR entry point takes a ledger, not an integer.**
   :func:`deflated_sharpe.deflated_sharpe_from_ledger` reads both ``n_trials`` and
   the trial-Sharpe variance from here, and stamps the ledger hash into the result's
   ``trials_source``. Passing an integer instead is still possible — but the result
   then prints ``DECLARED, NOT COUNTED`` in its own report, so the reader can see it.
5. **The chain detects edits, reordering and truncation.** Every record carries the
   SHA-256 of ``previous_hash || canonical_json(payload)``. A sidecar ``.head`` file
   holds the record count and the head hash, so deleting records from the tail — the
   easy way to shrink N — is caught by :meth:`TrialLedger.verify`.
6. **There is no public delete or amend.** The file is only ever opened for append.

The counting convention is stamped into every summary rather than assumed:
``unique-trial-ids-including-failed-and-abandoned``. That is the honest upper bound
on independent looks at the data.

RESEARCH FAMILIES
=================

Two runs are comparable trials only if they were searching the same thing. A
:class:`ResearchFamily` fingerprints the boundary — dataset, code, cost model,
objective, universe, split specification — and the ledger refuses to pool trials
across fingerprints silently. Change the fee assumption and you have started a new
family; the old trials no longer deflate the new result, and the ledger says so
instead of quietly adding them up.

WHAT THIS DOES NOT DO
=====================

It cannot count trials that never went through it. A sweep run in a notebook and
never registered is invisible here exactly as it is invisible everywhere else. The
ledger makes honest counting cheap and dishonest counting deliberate; it cannot make
it impossible. The only defence against that is pre-registration discipline: freeze
the candidate list before measuring anything.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import socket
import sys
import time
import traceback
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np

__all__ = [
    "TRIAL_COUNT_CONVENTION",
    "InsufficientTrialsError",
    "LedgerError",
    "LedgerFamilyError",
    "LedgerIntegrityError",
    "LedgerSummary",
    "ResearchFamily",
    "TrialLedger",
    "TrialRecord",
]

#: Which trials the reported N includes. Stamped into every summary so a reader
#: never has to guess whether failures were swept under the rug.
TRIAL_COUNT_CONVENTION = "unique-trial-ids-including-failed-and-abandoned"

_GENESIS = "0" * 64


class LedgerError(RuntimeError):
    """Base class for ledger failures."""


class LedgerIntegrityError(LedgerError):
    """The hash chain or the head sidecar does not verify."""


class LedgerFamilyError(LedgerError):
    """Trials from more than one research family were pooled without being named."""


class InsufficientTrialsError(LedgerError):
    """Not enough successful trials to estimate what the caller asked for."""


# --------------------------------------------------------------------------- #
# Canonical serialisation
# --------------------------------------------------------------------------- #


def _canonical(obj: Any) -> bytes:
    """Deterministic JSON bytes. ``allow_nan=False`` on purpose.

    A NaN objective silently poisons the trial-Sharpe variance, which silently
    poisons the DSR threshold. Better to fail at write time.
    """
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("utf-8")


def _sha256(*chunks: bytes) -> str:
    h = hashlib.sha256()
    for c in chunks:
        h.update(c)
    return h.hexdigest()


def content_hash(obj: Any) -> str:
    """SHA-256 of any JSON-serialisable object, canonically encoded."""
    return _sha256(_canonical(obj))


# --------------------------------------------------------------------------- #
# Research family
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class ResearchFamily:
    """The boundary within which two runs are comparable trials.

    Every field is part of the fingerprint. Change any of them — a different fee
    assumption, a re-pulled dataset, a rewritten signal — and you have started a new
    family, so old trials no longer deflate the new result.

    Parameters
    ----------
    boundary
        Human name for the search, e.g. ``"perp-14d-overnight-drift-v1"``.
    dataset_hash
        Hash of the exact input data. Never a filename or a date range.
    code_hash
        Hash of the strategy code, e.g. a git commit or a hash of the source.
    cost_model_hash
        Hash of the fee/funding/slippage assumptions. This is a separate field
        because changing the cost model changes every result, and it is the one
        people forget invalidates a comparison.
    objective
        The scalar being maximised, named in its units, e.g.
        ``"annualised_sharpe_net_of_fees"``.
    universe
        Instruments in scope.
    split_spec
        The validation split, e.g. ``"PurgedWalkForward(6, 60, pad=1D, horizon=5D)"``.
    """

    boundary: str
    dataset_hash: str
    code_hash: str
    cost_model_hash: str
    objective: str
    universe: tuple[str, ...] = ()
    split_spec: str = ""
    extra: Mapping[str, Any] = field(default_factory=dict)

    def payload(self) -> dict[str, Any]:
        d = asdict(self)
        d["universe"] = list(self.universe)
        d["extra"] = dict(self.extra)
        return d

    def fingerprint(self) -> str:
        return content_hash(self.payload())


# --------------------------------------------------------------------------- #
# Records
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class TrialRecord:
    """One trial's aggregated state, reconstructed from the ledger."""

    trial_id: str
    family_hash: str
    params: Mapping[str, Any]
    status: str  # "running" | "ok" | "failed" | "abandoned"
    objective: float | None
    metrics: Mapping[str, Any]
    executions: int
    first_seq: int
    last_seq: int
    error: str | None


@dataclass(frozen=True)
class LedgerSummary:
    """Counts, split the way the DSR needs them, plus the tamper-evident hash."""

    family_hash: str | None
    total_executions: int
    unique_trials: int
    successful_trials: int
    failed_trials: int
    abandoned_trials: int
    unresolved_trials: int
    duplicate_executions: int
    ledger_hash: str
    convention: str = TRIAL_COUNT_CONVENTION

    def report(self) -> str:
        return "\n".join(
            [
                f"family                {self.family_hash}",
                f"total executions      {self.total_executions}",
                f"unique trials         {self.unique_trials}   <- this is n_trials for the DSR",
                f"  successful          {self.successful_trials}",
                f"  failed              {self.failed_trials}",
                f"  abandoned           {self.abandoned_trials}",
                f"  unresolved (crash)  {self.unresolved_trials}",
                f"duplicate executions  {self.duplicate_executions}",
                f"convention            {self.convention}",
                f"ledger hash           {self.ledger_hash}",
            ]
        )


class _TrialHandle:
    """Handed to the body of a :meth:`TrialLedger.trial` block."""

    def __init__(self, trial_id: str, family_hash: str, params: Mapping[str, Any]) -> None:
        self.trial_id = trial_id
        self.family_hash = family_hash
        self.params = dict(params)
        self._objective: float | None = None
        self._metrics: dict[str, Any] = {}
        self._recorded = False

    def record(self, *, objective: float, **metrics: Any) -> None:
        """Report this trial's objective. Calling it twice overwrites; never appends."""
        value = float(objective)
        if not np.isfinite(value):
            raise ValueError(
                "objective must be finite; a NaN objective silently corrupts the "
                "trial-Sharpe variance the DSR threshold is built from"
            )
        self._objective = value
        self._metrics = dict(metrics)
        self._recorded = True


# --------------------------------------------------------------------------- #
# The ledger
# --------------------------------------------------------------------------- #


class TrialLedger:
    """Append-only, hash-chained trial ledger backed by a JSONL file.

    Single-process by design. The append path is ``open(..., "a")`` + ``flush`` +
    ``os.fsync``, so a crash truncates at a record boundary at worst, and
    :meth:`verify` detects that.
    """

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)
        self.head_path = self.path.with_suffix(self.path.suffix + ".head")
        self._records: list[dict[str, Any]] = []
        self._families: dict[str, dict[str, Any]] = {}
        self._load()

    # -- construction ------------------------------------------------------ #

    @classmethod
    def open(
        cls,
        path: str | os.PathLike[str],
        *,
        family: ResearchFamily | None = None,
    ) -> TrialLedger:
        """Open (creating if needed) and optionally register a research family."""
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        if not p.exists():
            p.touch()
        ledger = cls(p)
        ledger.verify()
        if family is not None:
            ledger.register_family(family)
        return ledger

    # -- persistence ------------------------------------------------------- #

    def _load(self) -> None:
        self._records = []
        self._families = {}
        if not self.path.exists():
            return
        with self.path.open("r", encoding="utf-8") as fh:
            for line_no, line in enumerate(fh):
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise LedgerIntegrityError(f"{self.path}: line {line_no + 1} is not valid JSON ({exc})") from exc
                self._records.append(rec)
                if rec.get("kind") == "family":
                    self._families[rec["family_hash"]] = rec["family"]

    def _append(self, payload: dict[str, Any]) -> dict[str, Any]:
        prev = self._records[-1]["hash"] if self._records else _GENESIS
        seq = len(self._records)
        body = dict(payload)
        body["seq"] = seq
        body["ts"] = datetime.now(UTC).isoformat()
        digest = _sha256(prev.encode("ascii"), _canonical(body))
        rec = dict(body)
        rec["prev"] = prev
        rec["hash"] = digest
        with self.path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, sort_keys=True, separators=(",", ":"), allow_nan=False))
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        self._records.append(rec)
        self._write_head()
        return rec

    def _write_head(self) -> None:
        head = {
            "count": len(self._records),
            "hash": self._records[-1]["hash"] if self._records else _GENESIS,
        }
        tmp = self.head_path.with_suffix(self.head_path.suffix + ".tmp")
        tmp.write_text(json.dumps(head, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.head_path)

    # -- integrity --------------------------------------------------------- #

    def verify(self) -> None:
        """Re-walk the chain and cross-check the head sidecar.

        Raises :class:`LedgerIntegrityError` on an edited record, a reordered
        record, or a truncated tail. Truncation is the failure that matters: it is
        the easy way to shrink ``n_trials`` after seeing a result, and the chain
        alone cannot see it — the sidecar is what catches it.
        """
        prev = _GENESIS
        for i, rec in enumerate(self._records):
            if rec.get("seq") != i:
                raise LedgerIntegrityError(f"record {i} has seq={rec.get('seq')}")
            if rec.get("prev") != prev:
                raise LedgerIntegrityError(f"record {i} does not chain to its predecessor")
            body = {k: v for k, v in rec.items() if k not in ("prev", "hash")}
            expect = _sha256(prev.encode("ascii"), _canonical(body))
            if rec.get("hash") != expect:
                raise LedgerIntegrityError(f"record {i} hash mismatch: content was modified")
            prev = expect

        if not self.head_path.exists():
            if self._records:
                raise LedgerIntegrityError("head sidecar is missing but records exist")
            return
        head = json.loads(self.head_path.read_text(encoding="utf-8"))
        if head["count"] != len(self._records) or head["hash"] != prev:
            raise LedgerIntegrityError(
                f"head sidecar says {head['count']} records ending {head['hash'][:12]}, "
                f"file has {len(self._records)} ending {prev[:12]} — records were "
                "removed or the file was rewritten"
            )

    def ledger_hash(self) -> str:
        return self._records[-1]["hash"] if self._records else _GENESIS

    # -- families ---------------------------------------------------------- #

    def register_family(self, family: ResearchFamily) -> str:
        """Register a research family; idempotent on its fingerprint."""
        fp = family.fingerprint()
        if fp not in self._families:
            self._append({"kind": "family", "family_hash": fp, "family": family.payload()})
            self._families[fp] = family.payload()
        self._active_family = fp
        return fp

    @property
    def families(self) -> dict[str, dict[str, Any]]:
        return dict(self._families)

    def _resolve_family(self, family_hash: str | None) -> str:
        if family_hash is not None:
            if family_hash not in self._families:
                raise LedgerFamilyError(f"family {family_hash} is not registered")
            return family_hash
        active: str | None = getattr(self, "_active_family", None)
        if active is not None:
            return active
        if len(self._families) == 1:
            return next(iter(self._families))
        raise LedgerFamilyError(
            f"{len(self._families)} research families are on this ledger; name one. "
            "Pooling trials across families would deflate against a search that was "
            "never run on this dataset, cost model or objective."
        )

    # -- recording --------------------------------------------------------- #

    def trial_id(self, params: Mapping[str, Any], *, family_hash: str | None = None) -> str:
        """Content hash of (family fingerprint, parameters). Deterministic."""
        fp = self._resolve_family(family_hash)
        return content_hash({"family": fp, "params": dict(params)})

    @contextmanager
    def trial(self, params: Mapping[str, Any], *, family_hash: str | None = None) -> Iterator[_TrialHandle]:
        """Register and evaluate one trial.

        The record is written **before** the body runs, so a crash, a timeout or a
        deliberate abort still counts. The body reports its result through
        ``handle.record(objective=...)``; not reporting one is ``"abandoned"`` and
        still counts.

        Examples
        --------
        >>> with ledger.trial({"lookback": 20, "threshold": 0.5}) as t:   # doctest: +SKIP
        ...     sr = evaluate(lookback=20, threshold=0.5)
        ...     t.record(objective=sr, turnover=12.4)
        """
        fp = self._resolve_family(family_hash)
        tid = self.trial_id(params, family_hash=fp)
        seen_before = any(r.get("kind") == "reserve" and r.get("trial_id") == tid for r in self._records)
        self._append(
            {
                "kind": "reserve",
                "trial_id": tid,
                "family_hash": fp,
                "params": dict(params),
                "duplicate": bool(seen_before),
                "env": {
                    "python": sys.version.split()[0],
                    "platform": platform.platform(),
                    "host": socket.gethostname(),
                    "pid": os.getpid(),
                },
            }
        )
        handle = _TrialHandle(tid, fp, params)
        started = time.monotonic()
        try:
            yield handle
        except BaseException as exc:
            self._append(
                {
                    "kind": "finalize",
                    "trial_id": tid,
                    "family_hash": fp,
                    "status": "failed",
                    "objective": None,
                    "metrics": {},
                    "error": f"{type(exc).__name__}: {exc}",
                    "traceback_head": traceback.format_exc(limit=3)[-800:],
                    "elapsed_s": round(time.monotonic() - started, 6),
                }
            )
            raise
        else:
            self._append(
                {
                    "kind": "finalize",
                    "trial_id": tid,
                    "family_hash": fp,
                    "status": "ok" if handle._recorded else "abandoned",
                    "objective": handle._objective,
                    "metrics": handle._metrics,
                    "error": None,
                    "elapsed_s": round(time.monotonic() - started, 6),
                }
            )

    # -- reading ----------------------------------------------------------- #

    def trials(self, *, family_hash: str | None = None) -> list[TrialRecord]:
        """Reconstruct per-trial state from the record stream."""
        fp = self._resolve_family(family_hash)
        state: dict[str, dict[str, Any]] = {}
        for rec in self._records:
            if rec.get("family_hash") != fp or rec.get("kind") not in ("reserve", "finalize"):
                continue
            tid = rec["trial_id"]
            if rec["kind"] == "reserve":
                s = state.setdefault(
                    tid,
                    {
                        "params": rec["params"],
                        "status": "running",
                        "objective": None,
                        "metrics": {},
                        "executions": 0,
                        "first_seq": rec["seq"],
                        "last_seq": rec["seq"],
                        "error": None,
                    },
                )
                s["executions"] += 1
                s["last_seq"] = rec["seq"]
            else:
                existing = state.get(tid)
                if existing is None:  # finalize without reserve: impossible via the API
                    raise LedgerIntegrityError(f"finalize for unknown trial {tid}")
                existing["status"] = rec["status"]
                existing["objective"] = rec["objective"]
                existing["metrics"] = rec["metrics"]
                existing["error"] = rec["error"]
                existing["last_seq"] = rec["seq"]
        return [TrialRecord(trial_id=tid, family_hash=fp, **s) for tid, s in state.items()]

    def summary(self, *, family_hash: str | None = None) -> LedgerSummary:
        fp = self._resolve_family(family_hash)
        trials = self.trials(family_hash=fp)
        total_exec = sum(t.executions for t in trials)
        return LedgerSummary(
            family_hash=fp,
            total_executions=total_exec,
            unique_trials=len(trials),
            successful_trials=sum(1 for t in trials if t.status == "ok"),
            failed_trials=sum(1 for t in trials if t.status == "failed"),
            abandoned_trials=sum(1 for t in trials if t.status == "abandoned"),
            unresolved_trials=sum(1 for t in trials if t.status == "running"),
            duplicate_executions=total_exec - len(trials),
            ledger_hash=self.ledger_hash(),
        )

    def n_trials(self, *, family_hash: str | None = None) -> int:
        """The DSR's ``n_trials``: unique trial ids, failures and abandons included."""
        return self.summary(family_hash=family_hash).unique_trials

    def objectives(self, *, family_hash: str | None = None) -> np.ndarray:
        """Objective values of the successful trials, in ledger order."""
        trials = sorted(
            (t for t in self.trials(family_hash=family_hash) if t.status == "ok"),
            key=lambda t: t.first_seq,
        )
        return np.array([t.objective for t in trials], dtype=float)

    def dsr_inputs(self, *, family_hash: str | None = None) -> tuple[int, float, str]:
        """``(n_trials, var_of_trial_objectives, provenance_string)`` for the DSR.

        The objective is assumed to be an **annualised** Sharpe — name it that way in
        the :class:`ResearchFamily` and the ledger keeps you honest about it.

        Raises :class:`InsufficientTrialsError` with fewer than two successful trials,
        because a one-point variance is not an estimate. Supply the variance
        explicitly in that case, and say in the write-up that you did.
        """
        fp = self._resolve_family(family_hash)
        self.verify()
        summary = self.summary(family_hash=fp)
        values = self.objectives(family_hash=fp)
        if values.size < 2:
            raise InsufficientTrialsError(
                f"{values.size} successful trials on family {fp[:12]}; the variance of "
                "trial Sharpes is not estimable. Pass var_trial_sharpe_annual "
                "explicitly to deflated_sharpe_ratio and record the assumption."
            )
        var = float(np.var(values, ddof=1))
        source = f"ledger:{self.path.name}:{summary.ledger_hash[:16]}:{fp[:12]}"
        return summary.unique_trials, var, source
