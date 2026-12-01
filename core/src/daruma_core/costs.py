"""What one decision costs in gas, from the measurement (F9, PRD Q8).

A decision sends four transactions: the commit, the reveal, the swap the vault runs and the settlement. Measured on
the real path on a fork of HSK Chain testnet (``tests/test_spine_fork.py``, written to ``evidence/gas/fork-133.json``,
read from the receipts by ``daruma_core.analysis.gas``), two decisions used 1,060,158 and 746,968 units (an earlier
run: 1,059,937 and 747,389); the first, whose storage writes are all fresh, is the dearer. Of the swap, the pool's own
work is what HSKSwap's QuoterV2 estimates (81,746 to 82,990 across the runs); the rest is the vault's checks around it
and the other three transactions. Gas units are set by the contracts' code, so they hold on any chain; the price of a
unit is read from the chain at the time.

Every place that prices a decision's gas takes it from here: the spine's facts for the kernel, the execution sizing,
and the backtests and twin.
"""

from __future__ import annotations

CYCLE_OVERHEAD_UNITS = 980_000
"""A decision's gas beyond the pool's own swap: the dearest measured cycle (1,060,158) less the smallest quoter
estimate measured beside it (81,746), 978,412, rounded up. ``tests/test_costs.py`` fails if the committed measurement
ever exceeds it."""

GAS_HEADROOM_BPS = 12_500
"""A quarter over the measurement, the same headroom the gateway gives every gas limit (``gateway/src/engine/fees.ts``):
a pool's ``observe`` costs more or less with the time it searches, and a decision on a new asset or a new day writes
fresh storage."""

POOL_SWAP_UNITS = 83_000
"""The pool's own swap as QuoterV2 estimated it on the measured cycles (at most 82,990), for a backtest whose frames
recorded no estimate."""

BPS = 10_000


def decision_gas_units(pool_swap_estimate: int) -> int:
    """The gas one decision is priced at: its measured overhead plus the quoter's estimate for the pool's swap, with
    the headroom, rounded up. A cost is never rounded down."""
    units = CYCLE_OVERHEAD_UNITS + max(pool_swap_estimate, 0)
    return -(-units * GAS_HEADROOM_BPS // BPS)
