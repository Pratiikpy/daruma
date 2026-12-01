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


# ------------------------------------------------------------------------------------------------ fee ceilings (F12)

STEP_GAS = {
    "commit": 122_807,
    "reveal": 143_440,
    "swap": 599_316,
    "settle": 198_311,
    "heartbeat": 29_886,
    "anchor": 100_164,
    "refUpdate": 35_242,
    "checkpoint": 142_315,
    "ruleFill": 623_142,
}
"""The most gas each kind of transaction has used, read from receipts (``evidence/gas/fork-133.json``; the paper run's
settlement on a mainnet fork, 198,311, and its reference updates, 34,843 to 35,242), except the checkpoint's,
estimated on the paper vault (none had been included when this was written); and a rule's fill, read from its
receipt on testnet's vault v2 (``0xa90c49db…``, 2026-12-01).
A kind not measured yet takes the largest measured step: a ceiling is a cap, not a price."""

GAS_HEADROOM_PCT = 125
"""The gateway's gas limit: the estimate times this, in percent (``gateway/src/engine/fees.ts``)."""
GAS_FLOOR = 60_000
"""The gateway's smallest gas limit (``fees.ts`` ``gasFloor``): a heartbeat of 29,886 is sent with 60,000. Leaving it
out sized the heartbeat's ceiling below what the engine needs, and the engine retired it (paper run, 2026-12-01)."""
FEE_GROWTH_BLOCKS = 7
"""The next block's base fee and six more of growth, each at most an eighth, as the engine bounds its fee cap."""
MAX_TIP_WEI = 2_000_000_000
"""The largest tip the engine pays (``gateway/src/reads/gas.ts``)."""
REPLACEMENTS = 2
"""Replacements the ceiling leaves room for, each raising the fees 15% (the engine's ``bumpPct``)."""
MAX_FEE_CEILING_WEI = 2 * 10**18
"""The most any one transaction may spend on fees: 2 HSK, above the largest step's ceiling at mainnet's 500 gwei
(about 1.33 HSK for the swap) and the same in the gateway (``gateway/src/engine/engine.ts``)."""


def fee_ceiling_wei(kind: str, base_fee_wei: int) -> int:
    """The fee ceiling an approval of ``kind`` carries at ``base_fee_wei``: the most the engine could need to send it
    and replace it twice, by its own rules, never above the absolute cap. Rounded up: a ceiling one wei short refuses
    a transaction that should go."""
    units = STEP_GAS.get(kind, max(STEP_GAS.values()))
    limit = max(-(-units * GAS_HEADROOM_PCT // 100), GAS_FLOOR)
    fee = base_fee_wei
    for _ in range(FEE_GROWTH_BLOCKS):
        fee = (fee * 9 + 7) // 8
    need = limit * (fee + MAX_TIP_WEI)
    for _ in range(REPLACEMENTS):
        need = -(-need * 115 // 100)
    return min(need, MAX_FEE_CEILING_WEI)
