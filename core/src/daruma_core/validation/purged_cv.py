"""Purged, embargoed cross-validation for overlapping financial labels.

WHY NAIVE K-FOLD LEAKS ON A FINANCIAL SERIES
============================================

A k-fold split is valid when the rows are exchangeable — when knowing row *i* tells
you nothing about row *j*. A financial label breaks that assumption twice, and the
two breaks compound.

**1. Labels overlap in time.** A supervised financial observation is almost never a
point. It is an interval: "at ``t0`` I predict the return realised by ``t1``". A
5-day-forward return computed on daily bars produces labels
``[t, t+5), [t+1, t+6), [t+2, t+7), …`` — every label shares four of its five days
with its neighbour. Put row ``t+2`` in the training fold and row ``t`` in the test
fold and the training row's *label* contains 60% of the test row's *label*. The
model is fitted on the answer sheet. Nothing about the feature matrix reveals this;
the leak lives entirely in the target, so no amount of feature hygiene finds it.
López de Prado, *Advances in Financial Machine Learning* (2018), ch. 7, is the
source; ``purge`` is his fix.

**2. Shuffling destroys the arrow of time.** ``KFold(shuffle=True)`` scatters test
rows uniformly through the training rows, so almost every test row is bracketed by
training rows drawn from minutes on either side of it. Serial correlation in
features (a 20-day moving average changes by 1/20th of one observation per bar) then
makes the nearest training row a near-duplicate of the test row. The model does not
need to generalise; it needs to interpolate. High-capacity models exploit this and
low-capacity models cannot, which is why the size of the leak is *model-dependent*
and cannot be reasoned about as a constant.

**3. Even a contiguous split leaks on the right-hand edge.** Purging removes
training rows whose label horizon overlaps the test horizon. It does not remove the
training rows that come immediately *after* the test fold and whose features were
built from data inside it — a 20-day feature computed one bar after the test fold
ends contains 19 test-fold bars. That is what the *embargo* is for: drop a further
window of training rows starting where the test labels end. Purge protects the
label; embargo protects the feature.

The demonstration that matters, and this module's own regression test: build a target
that is the mean of the next H draws of **pure noise**, so it is unpredictable by
construction, give the model one monotone clock feature, and score it. A shuffled
k-fold reports R² above +0.8. A purged, embargoed split reports R² below zero, which
is the truth. See ``tests/test_purged_cv.py::test_shuffled_kfold_manufactures_r2_on_noise``.

WHAT THIS MODULE FIXES RELATIVE TO THE REFERENCE IMPLEMENTATION
===============================================================

``purgedcv`` 0.1.3 (on PyPI) is correct and we use it as a differential oracle in
the tests. It has two silent no-ops that we refuse to reproduce, both pinned by
tests in ``tests/validation/test_purged_cv.py``:

* **``evaluation_times == prediction_times`` silently disables the purge.** A
  zero-width half-open interval ``[t, t)`` is empty, so it overlaps nothing, so no
  training row can ever be flagged — no matter how large the purge horizon. Fold
  sizes look plausible and there is no warning. Here, a zero-width label is a hard
  error by default (``on_point_labels="raise"``); ``"atom"`` opts in to the correct
  treatment, which is a unit-width atom ``[t, t+1)``.
* **``embargo`` is a no-op on walk-forward splits** while the docstring claims
  otherwise. Walk-forward candidate training rows are all strictly *before* the test
  fold, and the embargo only ever drops rows at or after the test fold's end. Here,
  passing an embargo to :class:`PurgedWalkForward` raises.

Every splitter in this module routes through one purge and one embargo primitive, so
the semantics cannot drift between splitters. :func:`overlap_fraction` and
:func:`assert_no_leakage` are a deliberately *separate*, brute-force code path — an
independent oracle rather than a re-run of the same function — and they are cheap
enough to leave switched on permanently.

CONVENTIONS
===========

* Label spans are **half-open**, ``[t0, t1)``. López de Prado's reference code
  (*Advances in Financial Machine Learning*, ch. 7) uses a closed comparison and
  therefore also drops the single training row whose ``t1`` lands exactly on a test
  row's ``t0``. Set ``pad=1`` (one time unit) to recover the book's behaviour.
* Times are normalised to **int64** — nanoseconds for datetime input, bar indices for
  integer input. Floats are rejected rather than silently rounded, because an
  off-by-epsilon boundary is exactly the failure this module exists to prevent.
* ``embargo`` is right-side only and **closed**: a training row is dropped when its
  ``t0`` falls in ``[t1_test, t1_test + embargo]``. Left-side protection is purge's
  job; doing it twice would silently double the gap.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from itertools import combinations
from math import comb
from typing import Literal

import numpy as np

__all__ = [
    "CombinatorialPurgedCV",
    "DegenerateLabelError",
    "EmbargoViolationError",
    "LabelSpan",
    "PurgedKFold",
    "PurgedWalkForward",
    "TemporalCVError",
    "TemporalLeakageError",
    "apply_embargo",
    "assert_no_leakage",
    "cpcv_path_layout",
    "fold_report",
    "overlap_fraction",
    "purge",
]


# --------------------------------------------------------------------------- #
# Exceptions
# --------------------------------------------------------------------------- #


class TemporalCVError(ValueError):
    """Base class for every failure this module raises."""


class DegenerateLabelError(TemporalCVError):
    """A label span has zero or negative width, which would disable the purge."""


class TemporalLeakageError(TemporalCVError):
    """A training row's label horizon overlaps a test row's label horizon."""


class EmbargoViolationError(TemporalCVError):
    """A training row starts inside the embargo window after a test fold."""


# --------------------------------------------------------------------------- #
# Time normalisation
# --------------------------------------------------------------------------- #


def _to_int64(times: object, *, name: str) -> np.ndarray:
    """Normalise a time-like sequence to int64.

    datetime64 becomes nanoseconds since epoch; integer input is taken as bar
    indices and passes through. Floats are rejected: a boundary comparison decided
    by floating-point representation error is the exact class of bug this module is
    built to eliminate.
    """
    arr = np.asarray(times)
    if arr.dtype.kind == "M":  # datetime64
        return arr.astype("datetime64[ns]").astype("int64")
    if arr.dtype.kind == "m":  # timedelta64
        return arr.astype("timedelta64[ns]").astype("int64")
    if arr.dtype.kind in "iu":
        return arr.astype("int64")
    if arr.dtype.kind == "f":
        raise TemporalCVError(
            f"{name} is floating point. Pass datetimes, or integer bar indices. "
            "Float times make interval boundaries depend on representation error."
        )
    if arr.dtype.kind == "O":
        # pandas Series of Timestamps, lists of datetimes, etc.
        try:
            return np.asarray(arr, dtype="datetime64[ns]").astype("int64")
        except Exception as exc:  # pragma: no cover - defensive
            raise TemporalCVError(f"cannot interpret {name} as times: {exc!r}") from exc
    raise TemporalCVError(f"cannot interpret {name} (dtype {arr.dtype}) as times")


def _scalar_to_int64(value: object, *, name: str) -> int:
    """Normalise a duration (Timedelta / timedelta64 / int) to int64 units."""
    if value is None:
        return 0
    if isinstance(value, (int, np.integer)):
        return int(value)
    arr = np.asarray(value)
    if arr.dtype.kind == "m":
        return int(arr.astype("timedelta64[ns]").astype("int64"))
    if arr.dtype.kind in "iu":
        return int(arr)
    if arr.dtype.kind == "O" and hasattr(value, "value"):  # pandas Timedelta
        return int(value.value)
    raise TemporalCVError(f"cannot interpret {name}={value!r} as a duration")


# --------------------------------------------------------------------------- #
# Label spans
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class LabelSpan:
    """The half-open label horizon ``[t0, t1)`` of every observation.

    This is the type that makes the purge un-disableable. Construction validates
    that no span is degenerate, so the ``evaluation_times == prediction_times``
    silent no-op cannot be reached by accident.

    Parameters
    ----------
    t0, t1
        int64 arrays, same length. ``t0`` is when the prediction is made, ``t1``
        when its label is fully determined.
    """

    t0: np.ndarray
    t1: np.ndarray

    def __post_init__(self) -> None:
        if self.t0.shape != self.t1.shape or self.t0.ndim != 1:
            raise TemporalCVError("t0 and t1 must be 1-D arrays of equal length")
        if self.t0.dtype != np.int64 or self.t1.dtype != np.int64:
            raise TemporalCVError("LabelSpan requires int64 arrays; use LabelSpan.build")

    def __len__(self) -> int:
        return int(self.t0.size)

    @classmethod
    def build(
        cls,
        prediction_times: object,
        evaluation_times: object | None = None,
        *,
        horizon: object | None = None,
        on_point_labels: Literal["raise", "atom"] = "raise",
    ) -> LabelSpan:
        """Build and validate a span.

        Supply either ``evaluation_times`` or ``horizon`` (a duration added to
        ``prediction_times``). Supplying neither, or supplying evaluation times
        equal to prediction times, is the silent-no-op trap and is refused unless
        ``on_point_labels="atom"``.

        ``on_point_labels="atom"`` widens a point label to ``[t, t+1)`` in the
        series' own units, which is the mathematically correct reading of a
        point-in-time label and keeps the purge armed.
        """
        t0 = _to_int64(prediction_times, name="prediction_times")
        if evaluation_times is not None and horizon is not None:
            raise TemporalCVError("pass evaluation_times or horizon, not both")
        if horizon is not None:
            t1 = t0 + _scalar_to_int64(horizon, name="horizon")
        elif evaluation_times is not None:
            t1 = _to_int64(evaluation_times, name="evaluation_times")
        else:
            t1 = t0.copy()

        if t0.shape != t1.shape:
            raise TemporalCVError("prediction_times and evaluation_times differ in length")
        if np.any(t1 < t0):
            raise DegenerateLabelError("some evaluation_times precede their prediction_times")

        degenerate = int(np.count_nonzero(t1 == t0))
        if degenerate:
            if on_point_labels == "raise":
                raise DegenerateLabelError(
                    f"{degenerate} of {t0.size} labels have zero width (t1 == t0). "
                    "A zero-width half-open interval overlaps nothing, so the purge "
                    "would silently do nothing. Set evaluation_times = prediction_times "
                    "+ label_horizon, or pass on_point_labels='atom' if the labels "
                    "really are point-in-time."
                )
            if on_point_labels != "atom":
                raise TemporalCVError(f"unknown on_point_labels={on_point_labels!r}")
            t1 = np.where(t1 == t0, t0 + 1, t1)

        return cls(t0=np.ascontiguousarray(t0), t1=np.ascontiguousarray(t1))


# --------------------------------------------------------------------------- #
# Interval primitives
# --------------------------------------------------------------------------- #


def _merge_intervals(starts: np.ndarray, ends: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Merge touching/overlapping half-open intervals into a disjoint sorted set.

    Merging (rather than taking the convex hull, which is what a naive
    "min start to max end" purge does) matters for combinatorial splits, where the
    test rows are several disconnected blocks: the hull would purge everything
    between the first and last test block.
    """
    if starts.size == 0:
        return starts.copy(), ends.copy()
    order = np.argsort(starts, kind="mergesort")
    s = starts[order]
    e = ends[order]
    out_s = [s[0]]
    out_e = [e[0]]
    for i in range(1, s.size):
        if s[i] <= out_e[-1]:
            if e[i] > out_e[-1]:
                out_e[-1] = e[i]
        else:
            out_s.append(s[i])
            out_e.append(e[i])
    return np.asarray(out_s, dtype=np.int64), np.asarray(out_e, dtype=np.int64)


def purge(
    train_idx: np.ndarray,
    test_idx: np.ndarray,
    span: LabelSpan,
    *,
    pad: int = 0,
) -> np.ndarray:
    """Drop training rows whose label horizon overlaps any test label horizon.

    Bidirectional by construction: ``[a, b)`` and ``[c, d)`` overlap iff
    ``a < d and c < b``, which covers both leading and trailing overlap — all three
    cases of the AFML ch. 7 purging snippet in one comparison.

    ``pad`` widens every test interval on both sides by that many time units.
    ``pad=1`` recovers the book's closed-interval behaviour.

    O(n log m): merge the test intervals, then binary-search. The independent
    brute-force check is :func:`overlap_fraction`.
    """
    train_idx = np.asarray(train_idx, dtype=np.int64)
    test_idx = np.asarray(test_idx, dtype=np.int64)
    if train_idx.size == 0 or test_idx.size == 0:
        return train_idx

    ms, me = _merge_intervals(span.t0[test_idx] - pad, span.t1[test_idx] + pad)

    a = span.t0[train_idx]
    b = span.t1[train_idx]
    # Merged intervals are disjoint and sorted, so `me` is strictly increasing and
    # the only candidate that can overlap [a, b) is the last one starting before b.
    k = np.searchsorted(ms, b, side="left") - 1
    overlaps = np.zeros(train_idx.size, dtype=bool)
    valid = k >= 0
    overlaps[valid] = a[valid] < me[k[valid]]
    return train_idx[~overlaps]


def apply_embargo(
    train_idx: np.ndarray,
    test_idx: np.ndarray,
    span: LabelSpan,
    *,
    embargo: int = 0,
) -> np.ndarray:
    """Drop training rows starting in ``[t1_test, t1_test + embargo]``.

    Right-side only and closed, per López de Prado, AFML ch. 7. Applied per test row and
    unioned, so a combinatorial split embargoes after each of its test blocks.
    """
    train_idx = np.asarray(train_idx, dtype=np.int64)
    test_idx = np.asarray(test_idx, dtype=np.int64)
    if embargo <= 0 or train_idx.size == 0 or test_idx.size == 0:
        return train_idx

    # Closed windows: widen by one unit so the half-open merge/search machinery
    # reproduces `<=` at the right edge exactly.
    ms, me = _merge_intervals(span.t1[test_idx], span.t1[test_idx] + embargo + 1)
    t0 = span.t0[train_idx]
    k = np.searchsorted(ms, t0, side="right") - 1
    inside = np.zeros(train_idx.size, dtype=bool)
    valid = k >= 0
    inside[valid] = t0[valid] < me[k[valid]]
    return train_idx[~inside]


# --------------------------------------------------------------------------- #
# Diagnostics — a deliberately independent code path
# --------------------------------------------------------------------------- #


def overlap_fraction(
    train_idx: np.ndarray,
    test_idx: np.ndarray,
    span: LabelSpan,
    *,
    pad: int = 0,
) -> float:
    """Fraction of training rows whose label overlaps any test label.

    Brute force, O(n·m), no merging and no binary search — a second implementation
    that shares no code with :func:`purge`. It is tool-neutral: it takes indices and
    times, never a splitter, so it will score anyone's folds, including sklearn's.
    """
    train_idx = np.asarray(train_idx, dtype=np.int64)
    test_idx = np.asarray(test_idx, dtype=np.int64)
    if train_idx.size == 0:
        return 0.0
    if test_idx.size == 0:
        return 0.0
    a = span.t0[train_idx][:, None]
    b = span.t1[train_idx][:, None]
    c = span.t0[test_idx][None, :] - pad
    d = span.t1[test_idx][None, :] + pad
    leaking = ((a < d) & (c < b)).any(axis=1)
    return float(np.count_nonzero(leaking) / train_idx.size)


def assert_no_leakage(
    train_idx: np.ndarray,
    test_idx: np.ndarray,
    span: LabelSpan,
    *,
    pad: int = 0,
    embargo: int = 0,
) -> None:
    """Raise if any training row leaks. Cheap enough to leave on permanently."""
    frac = overlap_fraction(train_idx, test_idx, span, pad=pad)
    if frac > 0.0:
        n = round(frac * np.asarray(train_idx).size)
        raise TemporalLeakageError(f"{n} training rows ({frac:.4%}) have label horizons overlapping the test fold")
    if embargo > 0:
        train_idx = np.asarray(train_idx, dtype=np.int64)
        test_idx = np.asarray(test_idx, dtype=np.int64)
        t0 = span.t0[train_idx][:, None]
        lo = span.t1[test_idx][None, :]
        hi = lo + embargo
        bad = ((t0 >= lo) & (t0 <= hi)).any(axis=1)
        if bad.any():
            raise EmbargoViolationError(f"{int(bad.sum())} training rows start inside the embargo window")


# --------------------------------------------------------------------------- #
# Splitters
# --------------------------------------------------------------------------- #


class _BasePurgedSplit:
    """Shared orchestration. Subclasses only decide which rows are test rows.

    Because purge and embargo are applied here and nowhere else, their semantics
    are identical across every splitter by construction.
    """

    def __init__(self, span: LabelSpan, *, pad: int = 0, embargo: object = 0) -> None:
        self.span = span
        self.pad = _scalar_to_int64(pad, name="pad")
        self.embargo = _scalar_to_int64(embargo, name="embargo")

    # -- subclass hook ----------------------------------------------------- #
    def _iter_test_indices(self, n_samples: int) -> Iterator[np.ndarray]:
        raise NotImplementedError

    def _candidate_train(self, n_samples: int, test_idx: np.ndarray) -> np.ndarray:
        mask = np.ones(n_samples, dtype=bool)
        mask[test_idx] = False
        return np.flatnonzero(mask).astype(np.int64)

    # -- public API -------------------------------------------------------- #
    def split(
        self, X: object = None, y: object = None, groups: object = None
    ) -> Iterator[tuple[np.ndarray, np.ndarray]]:
        n = len(self.span)
        if X is not None and len(X) != n:  # type: ignore[arg-type]
            raise TemporalCVError(
                f"X has {len(X)} rows but the label span has {n}"  # type: ignore[arg-type]
            )
        for test_idx in self._iter_test_indices(n):
            train_idx = self._candidate_train(n, test_idx)
            train_idx = purge(train_idx, test_idx, self.span, pad=self.pad)
            train_idx = apply_embargo(train_idx, test_idx, self.span, embargo=self.embargo)
            yield train_idx, test_idx

    def get_n_splits(self, X: object = None, y: object = None, groups: object = None) -> int:
        raise NotImplementedError


class PurgedKFold(_BasePurgedSplit):
    """K contiguous test folds in time order, with purge and embargo.

    No shuffling, ever: the folds are contiguous blocks in the original row order.
    The remainder rows when ``n % k != 0`` go to the first ``n % k`` folds.
    """

    def __init__(self, n_splits: int, span: LabelSpan, *, pad: int = 0, embargo: object = 0) -> None:
        if n_splits < 2:
            raise TemporalCVError("n_splits must be >= 2")
        super().__init__(span, pad=pad, embargo=embargo)
        self.n_splits = int(n_splits)

    def _iter_test_indices(self, n_samples: int) -> Iterator[np.ndarray]:
        if n_samples < self.n_splits:
            raise TemporalCVError(f"{n_samples} samples cannot make {self.n_splits} folds")
        sizes = np.full(self.n_splits, n_samples // self.n_splits, dtype=np.int64)
        sizes[: n_samples % self.n_splits] += 1
        start = 0
        for size in sizes:
            yield np.arange(start, start + size, dtype=np.int64)
            start += int(size)

    def get_n_splits(self, X: object = None, y: object = None, groups: object = None) -> int:
        return self.n_splits


class CombinatorialPurgedCV(_BasePurgedSplit):
    """Combinatorial purged cross-validation (AFML ch. 12).

    Split the rows into ``n_groups`` contiguous blocks and test on every combination
    of ``n_test_groups`` of them, so the number of folds is ``C(n_groups,
    n_test_groups)``. Each group is tested in ``C(n_groups-1, n_test_groups-1)`` of
    those folds, which is exactly the number of complete out-of-sample **paths**
    that can be reassembled — the reason to use CPCV at all. One walk-forward gives
    one equity curve and no dispersion; CPCV gives a distribution, and the number to
    report is the worst path, not the mean.

    ``n_splits`` here is the number of *folds* (unlike ``purgedcv``, where
    ``cv.n_splits`` is the block count and ``cv.get_n_splits()`` is the fold count —
    an easy trap to fall into).
    """

    def __init__(
        self,
        n_groups: int,
        n_test_groups: int,
        span: LabelSpan,
        *,
        pad: int = 0,
        embargo: object = 0,
    ) -> None:
        if n_groups < 2:
            raise TemporalCVError("n_groups must be >= 2")
        if not 1 <= n_test_groups < n_groups:
            raise TemporalCVError("need 1 <= n_test_groups < n_groups")
        super().__init__(span, pad=pad, embargo=embargo)
        self.n_groups = int(n_groups)
        self.n_test_groups = int(n_test_groups)
        self.n_splits = comb(self.n_groups, self.n_test_groups)
        self.n_paths = comb(self.n_groups - 1, self.n_test_groups - 1)

    def _group_bounds(self, n_samples: int) -> list[np.ndarray]:
        sizes = np.full(self.n_groups, n_samples // self.n_groups, dtype=np.int64)
        sizes[: n_samples % self.n_groups] += 1
        out = []
        start = 0
        for size in sizes:
            out.append(np.arange(start, start + size, dtype=np.int64))
            start += int(size)
        return out

    def _iter_test_indices(self, n_samples: int) -> Iterator[np.ndarray]:
        if n_samples < self.n_groups:
            raise TemporalCVError(f"{n_samples} samples cannot make {self.n_groups} groups")
        blocks = self._group_bounds(n_samples)
        for combo in combinations(range(self.n_groups), self.n_test_groups):
            yield np.concatenate([blocks[g] for g in combo])

    def group_combinations(self) -> list[tuple[int, ...]]:
        """The group ids tested by each fold, in the order ``split`` yields them."""
        return list(combinations(range(self.n_groups), self.n_test_groups))

    def get_n_splits(self, X: object = None, y: object = None, groups: object = None) -> int:
        return self.n_splits


def cpcv_path_layout(n_groups: int, n_test_groups: int) -> list[list[tuple[int, int]]]:
    """Assign every (fold, group) test block to a backtest path.

    Returns ``n_paths`` lists of ``(fold_index, group_index)`` pairs, each covering
    every group exactly once and in time order — i.e. each path is one complete
    out-of-sample run over the whole sample, assembled from different folds.
    """
    combos = list(combinations(range(n_groups), n_test_groups))
    n_paths = comb(n_groups - 1, n_test_groups - 1)
    per_group: dict[int, list[int]] = {g: [] for g in range(n_groups)}
    for fold, combo in enumerate(combos):
        for g in combo:
            per_group[g].append(fold)
    for g, folds in per_group.items():
        if len(folds) != n_paths:
            raise TemporalCVError(f"group {g} is tested {len(folds)} times, expected {n_paths}")
    return [[(per_group[g][p], g) for g in range(n_groups)] for p in range(n_paths)]


class PurgedWalkForward(_BasePurgedSplit):
    """Anchored or sliding walk-forward, purged.

    Candidate training rows are strictly before the test fold, so the only
    protection that can do anything is the purge. Passing an ``embargo`` therefore
    raises rather than silently doing nothing — the defect in
    ``purgedcv.WalkForwardSplit``, where the parameter is accepted, documented as
    effective, and measured to change train sizes by exactly zero.
    """

    def __init__(
        self,
        n_splits: int,
        test_size: int,
        span: LabelSpan,
        *,
        train_size: int | None = None,
        pad: int = 0,
        embargo: object = 0,
    ) -> None:
        if _scalar_to_int64(embargo, name="embargo") != 0:
            raise TemporalCVError(
                "embargo is meaningless on a walk-forward split: every candidate "
                "training row precedes the test fold, so a right-side embargo can "
                "never drop one. Set pad= instead, which widens the purge."
            )
        super().__init__(span, pad=pad, embargo=0)
        if n_splits < 1 or test_size < 1:
            raise TemporalCVError("n_splits and test_size must be >= 1")
        self.n_splits = int(n_splits)
        self.test_size = int(test_size)
        self.train_size = None if train_size is None else int(train_size)

    def _iter_test_indices(self, n_samples: int) -> Iterator[np.ndarray]:
        need = self.n_splits * self.test_size
        if need >= n_samples:
            raise TemporalCVError(
                f"{self.n_splits} folds of {self.test_size} need fewer than "
                f"{n_samples} samples, leaving no training rows"
            )
        first_test = n_samples - need
        for i in range(self.n_splits):
            start = first_test + i * self.test_size
            yield np.arange(start, start + self.test_size, dtype=np.int64)

    def _candidate_train(self, n_samples: int, test_idx: np.ndarray) -> np.ndarray:
        stop = int(test_idx[0])
        start = 0 if self.train_size is None else max(0, stop - self.train_size)
        return np.arange(start, stop, dtype=np.int64)

    def get_n_splits(self, X: object = None, y: object = None, groups: object = None) -> int:
        return self.n_splits


# --------------------------------------------------------------------------- #
# Convenience
# --------------------------------------------------------------------------- #


def fold_report(splitter: _BasePurgedSplit, X: object = None) -> list[dict[str, object]]:
    """One row per fold: sizes, the realised gap, and the measured leak fraction.

    The measured leak comes from the brute-force oracle, so a fold report that says
    0.0 is a second implementation agreeing with the first.
    """
    rows: list[dict[str, object]] = []
    span = splitter.span
    for i, (tr, te) in enumerate(splitter.split(X)):
        before = tr[tr < te[0]]
        gap = int(span.t0[te[0]] - span.t1[before[-1]]) if before.size else None
        rows.append(
            {
                "fold": i,
                "n_train": int(tr.size),
                "n_test": int(te.size),
                "test_start": int(te[0]),
                "test_stop": int(te[-1]),
                "gap_units_before_test": gap,
                "leak_fraction": overlap_fraction(tr, te, span, pad=splitter.pad),
            }
        )
    return rows
