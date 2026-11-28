"""The vault's records as the core sees them, and the two hashes the vault computes over them.

Field for field from ``contracts/src/MandateVault.sol`` (``Mandate``, ``PoolCfg``, ``Trade``) and the gateway's
``engine/calls.ts`` (which takes the same names in camelCase). ``mandate_hash`` is ``MandateRules.structHash(m, 0, 0)``
and ``execution_hash`` is ``TradeGates.executionHashOf``: recomputed here, the kernel can prove that the mandate it
rules on is the one in force on chain, and the minter can give the decision book the exact hash the vault will check.
"""

from __future__ import annotations

from dataclasses import dataclass, fields

from eth_abi.abi import encode
from eth_hash.auto import keccak

MANDATE_TYPE = (
    "Mandate(uint64 version,uint64 expiry,uint128 maxTradeQuote,uint128 dailyNotionalQuote,uint128 dailyCostQuote,"
    "uint16 maxTradesPerDay,uint32 cooldown,uint16 maxAssetBps,uint16 minCashBps,uint16 maxSlippageBps,"
    "uint16 maxSpotTwapBps,uint16 maxRefDevBps,uint16 maxImpactBps,uint16 dailyLossBps,uint16 minTradeProbBps,"
    "uint16 stopLossBps,uint16 trailingBps,uint32 maxHolding,uint16 takeProfitBps,uint16 exitSlipBps,"
    "uint32 twapWindow,uint32 heartbeatTimeout,bool closeOnHalt,uint256 nonce,uint256 deadline)"
)
MANDATE_TYPEHASH = keccak(MANDATE_TYPE.encode("ascii"))
# the solidity types of the mandate's fields, in order
_MANDATE_ABI = (
    "uint64", "uint64", "uint128", "uint128", "uint128", "uint16", "uint32", "uint16", "uint16", "uint16", "uint16",
    "uint16", "uint16", "uint16", "uint16", "uint16", "uint16", "uint32", "uint16", "uint16", "uint32", "uint32",
    "bool",
)  # fmt: skip
MAX_DEADLINE_AHEAD = 120
"""``TradeGates.MAX_DEADLINE_AHEAD``: a trade's deadline is at most this many seconds past the block."""
MAX_COMMIT_AGE_BLOCKS = 300
"""``DecisionBook.MAX_COMMIT_AGE_BLOCKS``."""


@dataclass(frozen=True)
class Mandate:
    """``MandateVault.Mandate``: the limits the owner set, in force on chain."""

    version: int
    expiry: int
    max_trade_quote: int
    daily_notional_quote: int
    daily_cost_quote: int
    max_trades_per_day: int
    cooldown: int
    max_asset_bps: int
    min_cash_bps: int
    max_slippage_bps: int
    max_spot_twap_bps: int
    max_ref_dev_bps: int
    max_impact_bps: int
    daily_loss_bps: int
    min_trade_prob_bps: int
    stop_loss_bps: int
    trailing_bps: int
    max_holding: int
    take_profit_bps: int
    exit_slip_bps: int
    twap_window: int
    heartbeat_timeout: int
    close_on_halt: bool

    @staticmethod
    def field_names() -> tuple[str, ...]:
        return tuple(f.name for f in fields(Mandate))

    def values(self) -> tuple[int | bool, ...]:
        return tuple(object.__getattribute__(self, name) for name in Mandate.field_names())


def mandate_hash(m: Mandate) -> bytes:
    """``MandateRules.structHash(m, 0, 0)``: the mandate's identity, as ``MandateVault.mandateHash()`` returns it."""
    values = m.values()
    first = encode(("bytes32", *_MANDATE_ABI[:11]), (MANDATE_TYPEHASH, *values[:11]))
    second = encode((*_MANDATE_ABI[11:], "uint256", "uint256"), (*values[11:], 0, 0))
    return keccak(first + second)


@dataclass(frozen=True)
class PoolConfig:
    """``MandateVault.PoolCfg`` for one listed pool, with the pool's own address."""

    pool: str
    asset: str
    asset_is_token0: bool
    fee: int
    enabled: bool
    sell_only: bool
    min_liquidity: int
    asset_code_hash: str


@dataclass(frozen=True)
class Trade:
    """``MandateVault.Trade``: what the agent asks the vault to do."""

    pool: str
    buy: bool
    amount_in: int
    min_out: int
    deadline: int
    decision_id: int


def execution_hash(chain_id: int, vault: str, mandate_version: int, t: Trade) -> bytes:
    """``TradeGates.executionHashOf``: the hash a trade's decision must commit to."""
    return keccak(
        encode(
            ("uint256", "address", "uint64", "address", "bool", "uint256", "uint256", "uint64"),
            (chain_id, vault, mandate_version, t.pool, t.buy, t.amount_in, t.min_out, t.deadline),
        )
    )
