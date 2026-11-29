"""Tests for :mod:`validation.purged_cv`.

Structure: reference behaviour, the leak-manufacturing proof, every recorded trap,
and a differential comparison against ``purgedcv`` as an independent oracle.
"""

from __future__ import annotations

from collections.abc import Iterable

import numpy as np
import pandas as pd
import pytest

from daruma_core.validation.purged_cv import (
    CombinatorialPurgedCV,
    DegenerateLabelError,
    EmbargoViolationError,
    LabelSpan,
    PurgedKFold,
    PurgedWalkForward,
    TemporalCVError,
    TemporalLeakageError,
    apply_embargo,
    assert_no_leakage,
    cpcv_path_layout,
    fold_report,
    overlap_fraction,
    purge,
)

from .conftest import make_overlapping_label_dataset, requires_purgedcv

# --------------------------------------------------------------------------- #
# LabelSpan — the guard that makes the purge un-disableable
# --------------------------------------------------------------------------- #


def test_point_labels_raise_because_they_would_disable_the_purge() -> None:
    """``evaluation_times == prediction_times`` silently disables ``purgedcv``'s purge.

    There, ``purge_horizon="5D"`` on point labels purges **0 of 20** rows with no
    warning and plausible fold sizes. Here it cannot be constructed by accident.
    """
    idx = pd.date_range("2020-01-01", periods=20, freq="D")
    with pytest.raises(DegenerateLabelError, match="zero width"):
        LabelSpan.build(idx)
    with pytest.raises(DegenerateLabelError, match="zero width"):
        LabelSpan.build(idx, evaluation_times=idx)


def test_point_labels_as_atoms_still_purge() -> None:
    """Opting in to point labels must still arm the purge, not disable it."""
    idx = pd.date_range("2020-01-01", periods=20, freq="D")
    span = LabelSpan.build(idx, on_point_labels="atom")
    train = np.arange(20)
    test = np.arange(8, 12)
    kept = purge(train, test, span, pad=int(pd.Timedelta(days=5).value))
    # The five days either side of the test block must be gone. purgedcv keeps all 20.
    assert set(kept).isdisjoint(set(test))
    assert kept.size < 15
    assert overlap_fraction(kept, test, span, pad=int(pd.Timedelta(days=5).value)) == 0.0


def test_float_times_are_rejected() -> None:
    with pytest.raises(TemporalCVError, match="floating point"):
        LabelSpan.build(np.arange(10, dtype=float), horizon=2)


def test_negative_horizon_rejected() -> None:
    idx = np.arange(10)
    with pytest.raises(DegenerateLabelError):
        LabelSpan.build(idx, evaluation_times=idx - 1)


# --------------------------------------------------------------------------- #
# purge / embargo primitives
# --------------------------------------------------------------------------- #


def test_purge_is_bidirectional() -> None:
    """AFML snippet 7.1 has three cases; one interval-overlap test covers all three."""
    t0 = np.arange(20)
    span = LabelSpan.build(t0, horizon=3)
    test = np.array([10, 11])
    kept = purge(np.arange(20), test, span)
    # Trailing overlap: rows 8, 9 have labels [8,11) and [9,12) reaching into the test.
    assert 8 not in kept and 9 not in kept
    # Leading overlap: rows 12, 13 start inside the test labels [10,13) and [11,14).
    assert 12 not in kept and 13 not in kept
    # Far enough away on both sides.
    assert 7 in kept and 14 in kept


def test_half_open_boundary_and_the_pad_that_recovers_the_book() -> None:
    """``[t0, t1)``: a label ending exactly where the test begins is kept.

    López de Prado's snippet uses ``<=`` and drops it. One row per boundary per
    fold. ``pad=1`` recovers his behaviour, which is what the docstring promises.
    """
    t0 = np.arange(20)
    span = LabelSpan.build(t0, horizon=2)
    test = np.array([10])
    assert 8 in purge(np.arange(20), test, span)  # label [8,10) touches [10,12)
    assert 8 not in purge(np.arange(20), test, span, pad=1)


def test_purge_merges_intervals_instead_of_taking_the_convex_hull() -> None:
    """The reason CPCV needs merged intervals rather than min-start/max-end.

    With two far-apart test blocks, a hull-based purge would delete everything
    between them. Here the rows in the middle survive.
    """
    t0 = np.arange(100)
    span = LabelSpan.build(t0, horizon=2)
    test = np.array([10, 11, 80, 81])
    kept = purge(np.arange(100), test, span)
    assert 45 in kept and 50 in kept and 60 in kept
    assert 9 not in kept and 82 not in kept


def test_embargo_is_right_side_only_and_closed() -> None:
    t0 = np.arange(30)
    span = LabelSpan.build(t0, horizon=2)
    test = np.array([10, 11])
    kept = apply_embargo(np.arange(30), test, span, embargo=3)
    # Test labels end at 12 and 13; the closed window is [12,15] u [13,16].
    for i in (12, 13, 14, 15, 16):
        assert i not in kept, i
    assert 17 in kept
    # Nothing before the test fold is touched: that is purge's job, not embargo's.
    assert 5 in kept and 9 in kept


def test_zero_embargo_is_the_identity() -> None:
    t0 = np.arange(30)
    span = LabelSpan.build(t0, horizon=2)
    train = np.arange(30)
    assert np.array_equal(apply_embargo(train, np.array([10]), span, embargo=0), train)


@pytest.mark.parametrize("seed", range(12))
def test_fast_purge_agrees_with_the_brute_force_oracle(seed: int) -> None:
    """The O(n log m) merge/search path must equal the O(n·m) double loop.

    These are two independent implementations. If they ever disagree, the fast one
    is wrong.
    """
    rng = np.random.default_rng(seed)
    n = 250
    t0 = np.sort(rng.integers(0, 5_000, n))
    t1 = t0 + rng.integers(1, 60, n)
    span = LabelSpan(t0=t0.astype(np.int64), t1=t1.astype(np.int64))
    test = np.sort(rng.choice(n, size=40, replace=False))
    train = np.setdiff1d(np.arange(n), test)
    pad = int(rng.integers(0, 20))
    kept = purge(train, test, span, pad=pad)
    assert overlap_fraction(kept, test, span, pad=pad) == 0.0
    # And it must not be over-aggressive: every dropped row really did overlap.
    dropped = np.setdiff1d(train, kept)
    if dropped.size:
        assert overlap_fraction(dropped, test, span, pad=pad) == 1.0


# --------------------------------------------------------------------------- #
# Splitters
# --------------------------------------------------------------------------- #


def test_purged_kfold_matches_sklearn_when_there_is_nothing_to_purge() -> None:
    """Atom labels, no pad, no embargo: contiguous folds must equal ``KFold``."""
    from sklearn.model_selection import KFold  # type: ignore[import-untyped]  # scikit-learn ships no type stubs

    n = 97  # deliberately not divisible by 5
    span = LabelSpan.build(np.arange(n), on_point_labels="atom")
    ours = list(PurgedKFold(5, span).split())
    theirs = list(KFold(5, shuffle=False).split(np.zeros((n, 1))))
    for (a_tr, a_te), (b_tr, b_te) in zip(ours, theirs, strict=True):
        assert np.array_equal(a_te, b_te)
        assert np.array_equal(a_tr, b_tr)


def test_every_splitter_yields_leak_free_folds() -> None:
    idx = pd.date_range("2020-01-01", periods=400, freq="D")
    span = LabelSpan.build(idx, horizon=pd.Timedelta(days=7))
    splitters = [
        PurgedKFold(5, span, embargo=pd.Timedelta(days=3)),
        CombinatorialPurgedCV(6, 2, span, embargo=pd.Timedelta(days=3)),
        PurgedWalkForward(4, 40, span),
    ]
    for cv in splitters:
        folds = list(cv.split())
        assert folds, type(cv).__name__
        for tr, te in folds:
            assert tr.size > 0
            assert_no_leakage(tr, te, span, embargo=cv.embargo)
            assert np.intersect1d(tr, te).size == 0


def test_walk_forward_refuses_a_meaningless_embargo() -> None:
    """In ``purgedcv`` the parameter is accepted, documented as effective, and
    measured to change train sizes by exactly zero. Here it raises."""
    span = LabelSpan.build(np.arange(100), horizon=2)
    with pytest.raises(TemporalCVError, match="meaningless on a walk-forward"):
        PurgedWalkForward(3, 10, span, embargo=5)


def test_walk_forward_is_strictly_causal_with_a_constant_gap() -> None:
    span = LabelSpan.build(np.arange(200), horizon=5)
    cv = PurgedWalkForward(4, 20, span)
    rows = fold_report(cv)
    assert len(rows) == 4
    for row, (tr, te) in zip(rows, cv.split(), strict=True):
        assert tr.max() < te.min()  # strictly causal
        assert row["leak_fraction"] == 0.0
        assert row["gap_units_before_test"] == 0  # label horizon exactly consumed
    # Expanding window by default: training grows.
    sizes = [n for r in rows if isinstance(n := r["n_train"], int)]
    assert len(sizes) == len(rows)
    assert sizes == sorted(sizes) and sizes[0] < sizes[-1]


def test_walk_forward_sliding_window_has_a_bounded_train_size() -> None:
    span = LabelSpan.build(np.arange(200), horizon=5)
    cv = PurgedWalkForward(4, 20, span, train_size=50)
    for tr, _ in cv.split():
        assert tr.size <= 50


def test_cpcv_fold_and_path_arithmetic() -> None:
    """``C(N,K)`` folds and ``C(N-1,K-1)`` complete out-of-sample paths."""
    span = LabelSpan.build(np.arange(600), horizon=3)
    cv = CombinatorialPurgedCV(6, 2, span)
    assert cv.n_splits == 15
    assert cv.n_paths == 5
    assert len(list(cv.split())) == 15

    layout = cpcv_path_layout(6, 2)
    assert len(layout) == 5
    for path in layout:
        assert [g for _, g in path] == list(range(6))  # each path covers everything once
    # Every (fold, group) test block is used exactly once across all paths.
    used = [pair for path in layout for pair in path]
    assert len(used) == len(set(used)) == 30


def test_cpcv_gives_dispersion_where_walk_forward_gives_one_number() -> None:
    """The reason to pay for CPCV: a distribution of outcomes, not a point.

    Reported number is the **worst** path, never the mean.
    """
    span = LabelSpan.build(np.arange(600), horizon=3)
    cv = CombinatorialPurgedCV(6, 2, span)
    rng = np.random.default_rng(0)
    r = rng.standard_normal(600) * 0.02
    per_fold = np.array([r[te].mean() for _, te in cv.split()])
    assert per_fold.size == 15
    assert per_fold.std() > 0
    assert per_fold.min() < per_fold.mean() < per_fold.max()


@pytest.mark.parametrize(
    "ctor,kwargs,match",
    [
        (PurgedKFold, dict(n_splits=1), "n_splits must be >= 2"),
        (CombinatorialPurgedCV, dict(n_groups=4, n_test_groups=4), "n_test_groups < n_groups"),
        (CombinatorialPurgedCV, dict(n_groups=1, n_test_groups=1), "n_groups must be >= 2"),
    ],
)
def test_splitter_construction_guards(
    ctor: type[PurgedKFold | CombinatorialPurgedCV], kwargs: dict[str, int], match: str
) -> None:
    span = LabelSpan.build(np.arange(50), horizon=2)
    with pytest.raises(TemporalCVError, match=match):
        ctor(span=span, **kwargs)


def test_walk_forward_refuses_to_leave_no_training_rows() -> None:
    span = LabelSpan.build(np.arange(30), horizon=2)
    with pytest.raises(TemporalCVError, match="leaving no training rows"):
        list(PurgedWalkForward(3, 10, span).split())


def test_x_length_mismatch_is_caught() -> None:
    span = LabelSpan.build(np.arange(50), horizon=2)
    with pytest.raises(TemporalCVError, match="has 10 rows but the label span has 50"):
        list(PurgedKFold(3, span).split(np.zeros((10, 2))))


# --------------------------------------------------------------------------- #
# Diagnostics
# --------------------------------------------------------------------------- #


def test_assert_no_leakage_actually_fires_on_a_leaky_split() -> None:
    """A validator that never fails is decoration. Feed it sklearn's shuffled fold."""
    from sklearn.model_selection import KFold

    n = 300
    span = LabelSpan.build(np.arange(n), horizon=10)
    tr, te = next(iter(KFold(5, shuffle=True, random_state=0).split(np.zeros((n, 1)))))
    frac = overlap_fraction(tr, te, span)
    assert frac > 0.9, frac
    with pytest.raises(TemporalLeakageError):
        assert_no_leakage(tr, te, span)


def test_assert_no_leakage_catches_an_embargo_violation() -> None:
    span = LabelSpan.build(np.arange(50), horizon=2)
    test = np.array([20, 21])
    train = purge(np.arange(50), test, span)  # purged, but no embargo applied
    with pytest.raises(EmbargoViolationError):
        assert_no_leakage(train, test, span, embargo=5)


def test_overlap_fraction_is_tool_neutral() -> None:
    """It takes indices and times, never a splitter, so it scores anyone's folds."""
    from sklearn.model_selection import KFold, TimeSeriesSplit

    n = 300
    span = LabelSpan.build(np.arange(n), horizon=10)
    scores = {}
    for name, cv in [
        ("shuffled_kfold", KFold(5, shuffle=True, random_state=0)),
        ("contiguous_kfold", KFold(5, shuffle=False)),
        ("time_series_split", TimeSeriesSplit(5)),
    ]:
        tr, te = list(cv.split(np.zeros((n, 1))))[2]
        scores[name] = overlap_fraction(tr, te, span)
    ours = PurgedKFold(5, span)
    tr, te = list(ours.split())[2]
    scores["purged_kfold"] = overlap_fraction(tr, te, span)

    assert scores["shuffled_kfold"] > 0.9
    assert 0.0 < scores["contiguous_kfold"] < 0.15  # only the fold edges leak
    assert scores["time_series_split"] > 0.0  # sklearn has no purge at all
    assert scores["purged_kfold"] == 0.0


# --------------------------------------------------------------------------- #
# THE KILL TEST — leakage manufactures skill out of nothing
# --------------------------------------------------------------------------- #


def test_shuffled_kfold_manufactures_r2_on_an_unpredictable_target() -> None:
    """The proof, and the regression test for the whole module.

    The target is the mean of the next H draws of pure noise; the only feature is a
    clock. Nothing can predict it, so the honest R² is <= 0. A shuffled k-fold with
    a high-capacity model reports a large positive R² anyway — it is reading
    neighbouring labels, not forecasting.

    A purged splitter must show that collapse: shuffled R² well above zero, purged
    R² below zero. If it cannot, the splitter is wrong.
    """
    from sklearn.ensemble import RandomForestRegressor  # type: ignore[import-untyped]  # scikit-learn ships no type stubs
    from sklearn.model_selection import KFold

    X, y, t0, t1 = make_overlapping_label_dataset(n=600, horizon=10, seed=3)
    span = LabelSpan.build(t0, evaluation_times=t1)

    def cv_r2(folds: Iterable[tuple[np.ndarray, np.ndarray]]) -> float:
        scores: list[float] = []
        for tr, te in folds:
            if tr.size < 20:
                continue
            m = RandomForestRegressor(n_estimators=60, random_state=0, n_jobs=1)
            m.fit(X[tr], y[tr])
            pred = m.predict(X[te])
            ss_res = float(((y[te] - pred) ** 2).sum())
            ss_tot = float(((y[te] - y[te].mean()) ** 2).sum())
            scores.append(1.0 - ss_res / ss_tot)
        return float(np.mean(scores))

    naive = cv_r2(KFold(5, shuffle=True, random_state=0).split(X))
    honest = cv_r2(PurgedKFold(5, span, embargo=pd.Timedelta(days=10)).split())

    assert naive > 0.5, f"the leak did not materialise (naive R2={naive:.3f})"
    assert honest < 0.0, f"purging did not remove the leak (purged R2={honest:.3f})"
    assert naive - honest > 1.0

    # And the mechanism, measured rather than asserted.
    tr, te = next(KFold(5, shuffle=True, random_state=0).split(X))
    assert overlap_fraction(tr, te, span) > 0.95
    tr, te = next(iter(PurgedKFold(5, span, embargo=pd.Timedelta(days=10)).split()))
    assert overlap_fraction(tr, te, span) == 0.0


def test_purging_keeps_a_real_signal() -> None:
    """The other half: a validator with no power is as useless as one with no teeth.

    Same shape, but the target is now a deterministic function of the feature. A
    purged split must still find it.
    """
    from sklearn.linear_model import Ridge  # type: ignore[import-untyped]  # scikit-learn ships no type stubs

    n, horizon = 600, 10
    t0 = pd.date_range("2022-01-01", periods=n, freq="D")
    span = LabelSpan.build(t0, evaluation_times=t0 + pd.Timedelta(days=horizon))
    rng = np.random.default_rng(0)
    X = rng.standard_normal((n, 1))
    y = 2.0 * X[:, 0] + 0.1 * rng.standard_normal(n)

    scores = []
    for tr, te in PurgedKFold(5, span, embargo=pd.Timedelta(days=10)).split():
        m = Ridge(alpha=1e-6).fit(X[tr], y[tr])
        pred = m.predict(X[te])
        ss_res = float(((y[te] - pred) ** 2).sum())
        ss_tot = float(((y[te] - y[te].mean()) ** 2).sum())
        scores.append(1.0 - ss_res / ss_tot)
    assert float(np.mean(scores)) > 0.95


# --------------------------------------------------------------------------- #
# Differential tests against the independent oracle
# --------------------------------------------------------------------------- #


@requires_purgedcv
@pytest.mark.parametrize("seed", range(6))
def test_purge_matches_purgedcv(seed: int) -> None:
    import purgedcv

    rng = np.random.default_rng(seed)
    n = 200
    start = pd.Timestamp("2021-01-01")
    offs = np.sort(rng.integers(0, 2000, n))
    t0 = start + pd.to_timedelta(offs, unit="D")
    t1 = t0 + pd.to_timedelta(rng.integers(1, 30, n), unit="D")
    span = LabelSpan.build(pd.DatetimeIndex(t0), evaluation_times=pd.DatetimeIndex(t1))

    test = np.sort(rng.choice(n, size=30, replace=False))
    train = np.setdiff1d(np.arange(n), test)
    horizon = pd.Timedelta(days=int(rng.integers(0, 10)))

    ours = purge(train, test, span, pad=int(horizon.value))
    theirs = purgedcv.purge(train, test, pd.Series(t0), pd.Series(t1), purge_horizon=horizon)
    assert np.array_equal(np.sort(ours), np.sort(np.asarray(theirs)))


@requires_purgedcv
@pytest.mark.parametrize("seed", range(6))
def test_embargo_matches_purgedcv(seed: int) -> None:
    import purgedcv

    rng = np.random.default_rng(seed)
    n = 200
    start = pd.Timestamp("2021-01-01")
    offs = np.sort(rng.integers(0, 2000, n))
    t0 = start + pd.to_timedelta(offs, unit="D")
    t1 = t0 + pd.to_timedelta(rng.integers(1, 30, n), unit="D")
    span = LabelSpan.build(pd.DatetimeIndex(t0), evaluation_times=pd.DatetimeIndex(t1))

    test = np.sort(rng.choice(n, size=30, replace=False))
    train = np.setdiff1d(np.arange(n), test)
    embargo = pd.Timedelta(days=int(rng.integers(1, 15)))

    ours = apply_embargo(train, test, span, embargo=int(embargo.value))
    theirs = purgedcv.apply_embargo(train, test, pd.Series(t0), pd.Series(t1), embargo=embargo)
    assert np.array_equal(np.sort(ours), np.sort(np.asarray(theirs)))


@requires_purgedcv
def test_purgedcv_point_label_no_op_is_real_and_we_do_not_share_it() -> None:
    """Pin the defect we are protecting against, so the claim stays true.

    ``purgedcv.purge`` with ``evaluation_times == prediction_times`` and a 5-day
    purge horizon removes **zero** rows. Our :class:`LabelSpan` refuses to build
    that input at all.
    """
    import purgedcv

    t = pd.Series(pd.date_range("2020-01-01", periods=20, freq="D"))
    train = np.arange(20)
    test = np.arange(9, 13)
    kept = purgedcv.purge(train, test, t, t, purge_horizon=pd.Timedelta(days=5))
    assert len(kept) == 20, "purgedcv now purges point labels; the reference behaviour has changed"

    armed = purgedcv.purge(train, test, t, t + pd.Timedelta(nanoseconds=1), purge_horizon=pd.Timedelta(days=5))
    assert len(armed) < 20, "one nanosecond should arm the purge"

    with pytest.raises(DegenerateLabelError):
        LabelSpan.build(pd.DatetimeIndex(t), evaluation_times=pd.DatetimeIndex(t))


@requires_purgedcv
def test_purgedcv_walk_forward_embargo_no_op_is_real() -> None:
    """Pin the embargo no-op: identical train sizes with and without an embargo."""
    import purgedcv

    n = 20
    t = pd.Series(pd.date_range("2020-01-01", periods=n, freq="D"))
    ev = t + pd.Timedelta(days=2)
    X = np.zeros((n, 1))

    def sizes(embargo: str | None) -> list[int]:
        cv = purgedcv.WalkForwardSplit(
            n_splits=3,
            test_size=5,
            prediction_times=t,
            evaluation_times=ev,
            embargo=embargo,
        )
        return [len(tr) for tr, _ in cv.split(X)]

    assert sizes(None) == sizes("10D"), "purgedcv now honours a walk-forward embargo; reference behaviour changed"
