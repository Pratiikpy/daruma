"""Validation infrastructure — the machinery that must be able to kill our own ideas.

Four modules, each closing one route by which a bad idea reaches production:

===================== =========================================================
``purged_cv``         Purged, embargoed splits for overlapping labels. Closes
                      the leak that lets a model read its own answer sheet.
``deflated_sharpe``   Deflated Sharpe Ratio, expected-max-from-noise, Minimum
                      Backtest Length. Closes the "best of N looks great" route.
``pbo``               Probability of Backtest Overfitting via CSCV. Closes the
                      "my selection procedure works" route.
``trial_ledger``      Append-only hash-chained trial ledger. Closes the route by
                      which N — the input to both statistics above — is
                      undercounted.
===================== =========================================================

The worked example the tests pin comes from the author's earlier research on eight
crypto perpetuals, 1,440 daily bars (3.9 years) per symbol:

* the expected maximum Sharpe from pure noise at 200 trials is **+2.766** trial-Sharpe
  standard deviations, against a best observed annualised Sharpe of **+0.229**
* ``minimum_backtest_length(200, 0.229)`` = **145.8 years**, against **3.9** held
* a 12 bps taker round trip is larger than the per-bar edge such a series can show,
  so turnover is the enemy

A discovery made on a sample that short cannot be proven on that sample, so the only
defensible research process is one that says so out loud — and these are the
instruments that make it say so.
"""

from __future__ import annotations

from . import deflated_sharpe, pbo, purged_cv, trial_ledger

__all__ = ["deflated_sharpe", "pbo", "purged_cv", "trial_ledger"]

__version__ = "0.1.0"
