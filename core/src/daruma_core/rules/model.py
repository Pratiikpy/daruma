"""A standing rule the owner gives the agent ("buy WETH under 1,650"), and when it holds (PRD T4).

A rule holds when the price it names is past its level at a **finalized** block, so a reorg can never fire it, and still
past it at the head, so it never acts on a dip that is half an hour gone (on HSK Chain the finalized tag trails the head
by about 27 minutes on mainnet and 48 on testnet, measured 2026-11-29). The price is checked two ways, both of which
must agree: what the pool would actually pay or charge for the rule's own amount (the quoter), and the pool's
time-weighted average, so one swap pushing the pool for a block cannot fire it.

Once it fires, the swap's minimum output is set from the level (``floor``): if the price moves past the level between
the decision and the swap, the vault reverts the swap. "Only when" is therefore kept by the vault, not by a check that
ran a few blocks earlier.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal
from typing import Any, Literal

from daruma_core.hashing import content_hash

Side = Literal["buy", "sell"]
Op = Literal["below", "above"]


@dataclass(frozen=True)
class Rule:
    pool: str
    side: Side
    op: Op
    level: str
    """Quote token per whole asset, as a decimal string (``"1650"``, ``"0.0785"``)."""
    amount: int
    """Base units spent: the quote token for a buy, the asset for a sell."""
    expires_at: int
    """Seconds since 1970; the rule lapses after it, fired or not."""
    text: str
    """The owner's words, kept with it."""
    created_at: int

    def __post_init__(self) -> None:
        if self.side not in ("buy", "sell") or self.op not in ("below", "above"):
            raise ValueError("a rule buys or sells, below or above a level")
        if Decimal(self.level) <= 0 or self.amount <= 0:
            raise ValueError("a rule needs a positive level and a positive amount")
        if self.expires_at <= self.created_at:
            raise ValueError("a rule must expire after it is made")

    @property
    def id(self) -> str:
        return content_hash(asdict(self))

    def view(self) -> dict[str, Any]:
        return {"id": self.id, **asdict(self)}


@dataclass(frozen=True)
class Observation:
    """The pool at one block, in quote token per whole asset."""

    block: int
    executable: Decimal
    """What the rule's own amount would pay (a buy) or get (a sell) per asset, from the quoter."""
    twap: Decimal


def past(level: Decimal, op: Op, price: Decimal) -> bool:
    return price < level if op == "below" else price > level


def holds(rule: Rule, finalized: Observation, head: Observation) -> tuple[bool, str]:
    """Whether the rule holds now, and why or why not, in plain words."""
    level = Decimal(rule.level)
    for name, ob in (("finalized", finalized), ("head", head)):
        for kind, price in (("executable", ob.executable), ("average", ob.twap)):
            if not past(level, rule.op, price):
                return False, f"at the {name} block {ob.block} the {kind} price {price:.6g} is not {rule.op} {level}"
    return True, f"the executable and average prices are {rule.op} {level} at the finalized block and the head"


def floor(rule: Rule, amount: int, asset_decimals: int, quote_decimals: int) -> int:
    """The least the swap may receive so its price is no worse than the level: asset units for a buy, quote units for a
    sell, rounded against the trade, so the vault reverts a fill past the level."""
    level = Decimal(rule.level)
    a, q = Decimal(10) ** asset_decimals, Decimal(10) ** quote_decimals
    if rule.side == "buy":  # paying `amount` quote at most `level` each: at least amount / level assets
        out = Decimal(amount) / q / level * a
        return int(out.to_integral_value(rounding=ROUND_CEILING))
    out = Decimal(amount) / a * level * q  # selling `amount` asset at least `level` each
    return int(out.to_integral_value(rounding=ROUND_CEILING if rule.op == "above" else ROUND_FLOOR))
