"""Tests for :mod:`validation.trial_ledger`.

The ledger's job is to make ``n_trials`` a ``COUNT`` rather than a recollection, so
most of these tests are attempts to *undercount* — and assertions that they fail.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from daruma_core.validation.deflated_sharpe import (
    deflated_sharpe_from_ledger,
    deflated_sharpe_ratio,
    required_sharpe_annual,
)
from daruma_core.validation.trial_ledger import (
    TRIAL_COUNT_CONVENTION,
    InsufficientTrialsError,
    LedgerFamilyError,
    LedgerIntegrityError,
    ResearchFamily,
    TrialLedger,
    content_hash,
)

from .conftest import BARS_PER_YEAR, returns_with_annual_sharpe


def make_family(**over: Any) -> ResearchFamily:
    kwargs: dict[str, Any] = dict(
        boundary="perp-14d-v1",
        dataset_hash="dataset-sha256-abc",
        code_hash="git-deadbeef",
        cost_model_hash="taker-6bps-per-side",
        objective="annualised_sharpe_net_of_fees",
        universe=("BTC", "ETH", "SOL"),
        split_spec="PurgedWalkForward(6, 60, pad=1D)",
    )
    kwargs.update(over)
    return ResearchFamily(**kwargs)


@pytest.fixture
def ledger(tmp_path: Path) -> TrialLedger:
    return TrialLedger.open(tmp_path / "trials.jsonl", family=make_family())


# --------------------------------------------------------------------------- #
# Counting: the six mechanisms
# --------------------------------------------------------------------------- #


def test_a_crashed_trial_is_still_counted() -> None:
    """Mechanism 1 and 2. This is the single most common way N gets undercounted.

    The record is written when the trial *starts*, so a trial that raises is on the
    ledger before it has a chance not to be.
    """
    import tempfile

    led = TrialLedger.open(Path(tempfile.mkdtemp()) / "l.jsonl", family=make_family())
    with pytest.raises(RuntimeError, match="boom"), led.trial({"lookback": 5}):
        raise RuntimeError("boom")

    s = led.summary()
    assert s.unique_trials == 1
    assert s.failed_trials == 1
    assert led.n_trials() == 1
    t = led.trials()[0]
    assert t.status == "failed" and t.error is not None and "RuntimeError: boom" in t.error


def test_a_trial_that_never_reports_a_result_is_still_counted(ledger: TrialLedger) -> None:
    """Mechanism 3. Silence is not absence."""
    with ledger.trial({"lookback": 7}):
        pass
    s = ledger.summary()
    assert s.unique_trials == 1 and s.abandoned_trials == 1 and s.successful_trials == 0


def test_a_keyboard_interrupt_is_still_counted(ledger: TrialLedger) -> None:
    """``BaseException``, not ``Exception``: Ctrl-C mid-sweep must not erase trials."""
    with pytest.raises(KeyboardInterrupt), ledger.trial({"lookback": 9}):
        raise KeyboardInterrupt
    assert ledger.n_trials() == 1
    assert ledger.summary().failed_trials == 1


def test_duplicates_are_separated_from_unique_trials(ledger: TrialLedger) -> None:
    for _ in range(3):
        with ledger.trial({"lookback": 20}) as t:
            t.record(objective=1.0)
    with ledger.trial({"lookback": 21}) as t:
        t.record(objective=1.1)

    s = ledger.summary()
    assert s.unique_trials == 2
    assert s.total_executions == 4
    assert s.duplicate_executions == 2
    assert s.convention == TRIAL_COUNT_CONVENTION


def test_the_counting_convention_is_stamped_not_assumed(ledger: TrialLedger) -> None:
    with ledger.trial({"a": 1}) as t:
        t.record(objective=0.5)
    assert "unique-trial-ids-including-failed-and-abandoned" in ledger.summary().report()


def test_n_trials_counts_failures_and_abandons(ledger: TrialLedger) -> None:
    for i in range(4):
        with ledger.trial({"i": i}) as t:
            t.record(objective=float(i))
    with pytest.raises(ValueError), ledger.trial({"i": 100}):
        raise ValueError("x")
    with ledger.trial({"i": 200}):
        pass

    s = ledger.summary()
    assert (s.successful_trials, s.failed_trials, s.abandoned_trials) == (4, 1, 1)
    assert ledger.n_trials() == 6, "an honest N is the upper bound on looks at the data"


def test_there_is_no_public_delete_or_amend(ledger: TrialLedger) -> None:
    """Mechanism 6, enforced as an API-surface assertion."""
    banned = {"delete", "remove", "amend", "update", "pop", "truncate", "rewrite", "clear"}
    public = {a for a in dir(ledger) if not a.startswith("_")}
    assert not (public & banned), public & banned


# --------------------------------------------------------------------------- #
# Integrity: mechanism 5
# --------------------------------------------------------------------------- #


def _fill(led: TrialLedger, n: int = 6) -> None:
    for i in range(n):
        with led.trial({"i": i}) as t:
            t.record(objective=float(i) / 10.0)


def test_verify_passes_on_an_untouched_ledger(ledger: TrialLedger) -> None:
    _fill(ledger)
    ledger.verify()


def test_truncating_the_tail_is_detected(ledger: TrialLedger, tmp_path: Path) -> None:
    """The easy way to shrink N after seeing a result. The chain alone cannot see
    it — the head sidecar is what catches it."""
    _fill(ledger)
    p = ledger.path
    lines = p.read_text(encoding="utf-8").splitlines()
    p.write_text("\n".join(lines[:-4]) + "\n", encoding="utf-8")

    reopened = TrialLedger(p)
    with pytest.raises(LedgerIntegrityError, match="records were removed"):
        reopened.verify()


def test_editing_a_record_is_detected(ledger: TrialLedger) -> None:
    _fill(ledger)
    p = ledger.path
    text = p.read_text(encoding="utf-8")
    assert '"objective":0.5' in text
    p.write_text(text.replace('"objective":0.5', '"objective":9.9'), encoding="utf-8")

    with pytest.raises(LedgerIntegrityError, match="content was modified"):
        TrialLedger(p).verify()


def test_reordering_records_is_detected(ledger: TrialLedger) -> None:
    _fill(ledger)
    p = ledger.path
    lines = p.read_text(encoding="utf-8").splitlines()
    lines[3], lines[5] = lines[5], lines[3]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")

    with pytest.raises(LedgerIntegrityError):
        TrialLedger(p).verify()


def test_deleting_the_head_sidecar_is_detected(ledger: TrialLedger) -> None:
    _fill(ledger)
    ledger.head_path.unlink()
    with pytest.raises(LedgerIntegrityError, match="head sidecar is missing"):
        TrialLedger(ledger.path).verify()


def test_corrupt_json_is_detected(ledger: TrialLedger) -> None:
    _fill(ledger)
    with ledger.path.open("a", encoding="utf-8") as fh:
        fh.write("{not json\n")
    with pytest.raises(LedgerIntegrityError, match="not valid JSON"):
        TrialLedger(ledger.path)


def test_a_forged_record_appended_by_hand_is_detected(ledger: TrialLedger) -> None:
    """Appending a plausible-looking record without the chain is caught."""
    _fill(ledger)
    forged = {
        "kind": "finalize",
        "seq": 99,
        "ts": "2026-01-01T00:00:00+00:00",
        "trial_id": "x",
        "family_hash": "y",
        "status": "ok",
        "objective": 5.0,
        "metrics": {},
        "error": None,
        "prev": "0" * 64,
        "hash": "f" * 64,
    }
    with ledger.path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(forged) + "\n")
    with pytest.raises(LedgerIntegrityError):
        TrialLedger(ledger.path).verify()


def test_ledger_survives_a_reopen(ledger: TrialLedger) -> None:
    _fill(ledger, 5)
    before = ledger.summary()
    after = TrialLedger(ledger.path).summary()
    assert before == after
    assert before.ledger_hash == after.ledger_hash


# --------------------------------------------------------------------------- #
# Research families
# --------------------------------------------------------------------------- #


def test_family_fingerprint_is_deterministic_and_sensitive() -> None:
    a = make_family()
    assert a.fingerprint() == make_family().fingerprint()
    for field, value in [
        ("cost_model_hash", "taker-12bps-per-side"),
        ("dataset_hash", "dataset-sha256-xyz"),
        ("objective", "annualised_sharpe_gross"),
        ("split_spec", "KFold(5, shuffle=True)"),
        ("universe", ("BTC",)),
    ]:
        assert make_family(**{field: value}).fingerprint() != a.fingerprint(), field


def test_changing_the_cost_model_starts_a_new_family(tmp_path: Path) -> None:
    """Change the fee assumption and the old trials no longer deflate the new result.

    For a daily-rebalanced perpetuals strategy the fee assumption can *be* the
    result — a 12 bps taker round trip can exceed the edge itself — so pooling
    across cost models would deflate against a search that was never run.
    """
    led = TrialLedger.open(tmp_path / "l.jsonl", family=make_family())
    with led.trial({"i": 0}) as t:
        t.record(objective=1.0)

    new_fp = led.register_family(make_family(cost_model_hash="taker-12bps-per-side"))
    with led.trial({"i": 0}) as t:
        t.record(objective=1.0)

    assert len(led.families) == 2
    assert led.n_trials(family_hash=new_fp) == 1
    with pytest.raises(LedgerFamilyError, match="name one"):
        TrialLedger(led.path).n_trials()


def test_identical_params_in_different_families_are_different_trials(tmp_path: Path) -> None:
    led = TrialLedger.open(tmp_path / "l.jsonl", family=make_family())
    a = led.trial_id({"i": 1})
    b_fp = led.register_family(make_family(dataset_hash="other"))
    b = led.trial_id({"i": 1}, family_hash=b_fp)
    assert a != b


def test_an_unregistered_family_hash_is_refused(ledger: TrialLedger) -> None:
    with pytest.raises(LedgerFamilyError, match="is not registered"):
        ledger.n_trials(family_hash="0" * 64)


def test_trial_id_is_a_content_hash_of_params(ledger: TrialLedger) -> None:
    assert ledger.trial_id({"a": 1, "b": 2}) == ledger.trial_id({"b": 2, "a": 1})
    assert ledger.trial_id({"a": 1}) != ledger.trial_id({"a": 2})


def test_content_hash_is_canonical() -> None:
    assert content_hash({"a": 1, "b": [2, 3]}) == content_hash({"b": [2, 3], "a": 1})
    assert len(content_hash({"a": 1})) == 64


# --------------------------------------------------------------------------- #
# DSR inputs
# --------------------------------------------------------------------------- #


def test_nan_objective_is_refused_at_write_time(ledger: TrialLedger) -> None:
    """A NaN objective silently poisons the trial-Sharpe variance, which silently
    poisons the DSR threshold. Fail at the earliest possible point."""
    with pytest.raises(ValueError, match="must be finite"), ledger.trial({"i": 0}) as t:
        t.record(objective=float("nan"))
    # ...and the failed attempt still counts as a trial.
    assert ledger.n_trials() == 1


def test_dsr_inputs_refuse_a_one_point_variance(ledger: TrialLedger) -> None:
    with ledger.trial({"i": 0}) as t:
        t.record(objective=1.0)
    with pytest.raises(InsufficientTrialsError, match="not estimable"):
        ledger.dsr_inputs()


def test_dsr_inputs_are_the_counted_values(ledger: TrialLedger) -> None:
    rng = np.random.default_rng(0)
    values = [float(v) for v in rng.normal(0.3, 0.4, 25)]
    for i, v in enumerate(values):
        with ledger.trial({"i": i}) as t:
            t.record(objective=v)
    with pytest.raises(ValueError), ledger.trial({"i": 999}):
        raise ValueError("x")

    n, var, source = ledger.dsr_inputs()
    assert n == 26, "the failed trial counts toward N"
    assert var == pytest.approx(float(np.var(values, ddof=1)))
    assert source.startswith("ledger:trials.jsonl:")
    assert ledger.summary().ledger_hash[:16] in source


def test_dsr_from_ledger_stamps_provenance_and_says_counted(ledger: TrialLedger) -> None:
    rng = np.random.default_rng(1)
    for i, v in enumerate(rng.normal(0.2, 0.5, 40)):
        with ledger.trial({"i": i}) as t:
            t.record(objective=float(v))

    r = returns_with_annual_sharpe(1.0, seed=0)
    res = deflated_sharpe_from_ledger(r, ledger, bars_per_year=BARS_PER_YEAR)
    assert res.n_trials == 40
    assert res.trials_source.startswith("ledger:")
    assert "counted:" in res.report()
    assert "DECLARED, NOT COUNTED" not in res.report()


def test_declaring_n_trials_by_hand_is_visibly_flagged() -> None:
    """Passing an integer is still possible; it just cannot be done quietly."""
    r = returns_with_annual_sharpe(1.0, seed=0)
    res = deflated_sharpe_ratio(r, n_trials=200, var_trial_sharpe_annual=0.25, bars_per_year=BARS_PER_YEAR)
    assert "DECLARED, NOT COUNTED" in res.report()


def test_dsr_from_ledger_verifies_integrity_first(ledger: TrialLedger) -> None:
    rng = np.random.default_rng(2)
    for i, v in enumerate(rng.normal(0.2, 0.5, 10)):
        with ledger.trial({"i": i}) as t:
            t.record(objective=float(v))
    lines = ledger.path.read_text(encoding="utf-8").splitlines()
    ledger.path.write_text("\n".join(lines[:-6]) + "\n", encoding="utf-8")

    tampered = TrialLedger(ledger.path)
    with pytest.raises(LedgerIntegrityError):
        deflated_sharpe_from_ledger(returns_with_annual_sharpe(1.0, seed=0), tampered, bars_per_year=BARS_PER_YEAR)


def test_dsr_from_ledger_rejects_a_non_ledger() -> None:
    with pytest.raises(TypeError, match="must be a TrialLedger"):
        deflated_sharpe_from_ledger(returns_with_annual_sharpe(1.0, seed=0), 200, bars_per_year=BARS_PER_YEAR)


def test_undercounting_by_hand_changes_the_verdict(ledger: TrialLedger) -> None:
    """Why any of this matters, demonstrated as a number.

    The same returns, the same data, the same search — and a trial count taken from
    memory instead of from the record flips the answer.
    """
    rng = np.random.default_rng(3)
    for i, v in enumerate(rng.normal(0.0, 0.5, 200)):
        with ledger.trial({"i": i}) as t:
            t.record(objective=float(v))

    n_counted, var, _ = ledger.dsr_inputs()
    assert n_counted == 200

    # Pick a Sharpe that sits between the two hurdles, so the *only* thing deciding
    # the verdict is the trial count. Derived, not guessed, so the test cannot rot.
    lo = required_sharpe_annual(n_obs=1440, n_trials=10, var_trial_sharpe_annual=var, bars_per_year=BARS_PER_YEAR)
    hi = required_sharpe_annual(n_obs=1440, n_trials=200, var_trial_sharpe_annual=var, bars_per_year=BARS_PER_YEAR)
    assert lo < hi
    r = returns_with_annual_sharpe(0.5 * (lo + hi), n=1440, seed=0)

    counted = deflated_sharpe_from_ledger(r, ledger, bars_per_year=BARS_PER_YEAR)
    remembered = deflated_sharpe_ratio(
        r,
        n_trials=10,  # "I tried about ten things"
        var_trial_sharpe_annual=var,
        bars_per_year=BARS_PER_YEAR,
    )
    assert counted.n_trials == 200
    assert remembered.dsr is not None and counted.dsr is not None
    assert remembered.sr_star_annual is not None and counted.sr_star_annual is not None
    assert remembered.dsr > counted.dsr
    assert remembered.sr_star_annual < counted.sr_star_annual
    assert remembered.passes and not counted.passes, (
        f"undercounting must be able to flip the verdict: "
        f"counted DSR={counted.dsr:.4f}, remembered DSR={remembered.dsr:.4f}"
    )
