"""Shared fixtures: synthetic datasets whose honest answer is known in advance.

Cross-validation splitters are not models; they are leakage controls. So the fair
test is not "whose accuracy is higher" but "how much leakage does the splitter admit
on a task whose honest answer is known".

Every fixture below has a known honest answer, so a test can assert the tool found
it rather than asserting the tool ran.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

# Crypto perpetuals trade every day. 252 is the equity-session year and would make
# every Sharpe in this package wrong by a factor of 1.204.
BARS_PER_YEAR = 365

#: A 12 bps taker round trip, typical of a crypto perpetuals venue.
ROUND_TRIP_COST = 0.0012

#: Best annualised Sharpe observed in the worked example: the author's earlier
#: research on eight crypto perpetuals, 1,440 daily bars.
EXAMPLE_OBSERVED_SR = 0.229

#: Expected maximum Sharpe from noise at 200 trials, V[SR]=1. Hand-computed, and
#: reproduced exactly by ``purgedcv._expected_max_z(200)``.
EXPECTED_MAX_Z_200 = 2.765523904633547

#: ``minimum_backtest_length(200, 0.229)``, in years, against 3.9 held.
MIN_BTL_200_AT_EXAMPLE_SR = 145.84242228598958


try:  # pragma: no cover - environment dependent
    import purgedcv  # noqa: F401

    HAS_PURGEDCV = True
except Exception:  # pragma: no cover
    HAS_PURGEDCV = False

requires_purgedcv = pytest.mark.skipif(
    not HAS_PURGEDCV,
    reason="purgedcv (the independent oracle) is not installed in this interpreter",
)


@pytest.fixture(scope="session")
def daily_index() -> pd.DatetimeIndex:
    """1,440 daily bars, i.e. 3.9 years — the shape of the worked example."""
    return pd.date_range("2021-01-01", periods=1440, freq="D")


def make_overlapping_label_dataset(
    n: int = 600, horizon: int = 10, seed: int = 0
) -> tuple[np.ndarray, np.ndarray, pd.DatetimeIndex, pd.DatetimeIndex]:
    """A target that is **unpredictable by construction**, with overlapping labels.

    ``y[t] = mean(noise[t+1 : t+1+horizon])`` where ``noise`` is IID. The only
    feature is a monotone clock, which carries no information about future noise.
    The honest R² is therefore ``<= 0`` for every model.

    Neighbouring labels share ``horizon - 1`` of their ``horizon`` draws, so a
    shuffled k-fold puts a training row's answer sheet next to the test row. That is
    the leak, and it is entirely in the target: no feature inspection finds it.

    On this structure a RandomForest scores a large positive R² under shuffled
    k-fold and a negative R² under purged k-fold.
    """
    rng = np.random.default_rng(seed)
    noise = rng.standard_normal(n + horizon + 1)
    y = np.array([noise[t + 1 : t + 1 + horizon].mean() for t in range(n)])
    X = np.arange(n, dtype=float).reshape(-1, 1)  # a clock, and nothing else
    t0 = pd.date_range("2022-01-01", periods=n, freq="D")
    t1 = t0 + pd.Timedelta(days=horizon)
    return X, y, t0, t1


def make_trial_matrix(
    n_obs: int = 1000,
    n_configs: int = 50,
    seed: int = 0,
    planted_edge: float | None = None,
    edge_column: int = 0,
    correlation: float = 0.0,
) -> np.ndarray:
    """``(T, N)`` per-period performance matrix for CSCV.

    With ``planted_edge=None`` every column is pure noise, so the honest answer is
    "the selection procedure adds nothing" and PBO should land in its null band.
    With a planted edge on one column the honest answer is "selection works" and PBO
    should collapse toward zero.

    ``correlation`` induces a common factor, which is what a real parameter sweep
    produces — neighbouring parameter values give near-identical PnL series.
    """
    rng = np.random.default_rng(seed)
    idio = rng.standard_normal((n_obs, n_configs))
    M: np.ndarray
    if correlation > 0.0:
        common = rng.standard_normal((n_obs, 1))
        M = np.sqrt(correlation) * common + np.sqrt(1.0 - correlation) * idio
    else:
        M = idio
    if planted_edge is not None:
        M[:, edge_column] += planted_edge
    return M


def returns_with_annual_sharpe(
    sharpe_annual: float,
    *,
    n: int = 1440,
    daily_vol: float = 0.02,
    seed: int = 0,
    bars_per_year: int = BARS_PER_YEAR,
) -> np.ndarray:
    """IID returns whose **realised** per-bar Sharpe is exactly the target.

    The draw is z-scored before rescaling, so the sample Sharpe is the requested one
    rather than a noisy draw around it. That makes every downstream assertion exact
    instead of probabilistic — a test that fails 1 run in 20 is a test nobody trusts.
    """
    rng = np.random.default_rng(seed)
    z = rng.standard_normal(n)
    z = (z - z.mean()) / z.std(ddof=0)
    scaled: np.ndarray = z * daily_vol + sharpe_annual / np.sqrt(bars_per_year) * daily_vol
    return scaled


def best_of_n_noise_strategies(
    n_trials: int = 200,
    n_obs: int = 1440,
    seed: int = 0,
    daily_vol: float = 0.02,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Run ``n_trials`` strategies on pure noise and keep the winner.

    Returns ``(winner_returns, all_annual_sharpes, all_returns)``. The winner's true
    Sharpe is **zero by construction** — it is the maximum of N draws and nothing
    more. Any statistic that calls it significant has failed.
    """
    rng = np.random.default_rng(seed)
    R = rng.standard_normal((n_obs, n_trials)) * daily_vol
    sr = R.mean(axis=0) / R.std(axis=0, ddof=0) * np.sqrt(BARS_PER_YEAR)
    winner = int(np.argmax(sr))
    return R[:, winner], sr, R
