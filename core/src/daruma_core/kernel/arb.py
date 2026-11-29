"""The kernel's ruling on an arbitrage (PRD T3, AR4): a short list of gates, every one evaluated, sealed with a content
hash and replayable from the facts it names, as the trade kernel's rulings are.

An arbitrage through ``ArbExecutor`` never spends the vault's money: it takes the asset on credit and repays inside one
transaction, or reverts. So the trade kernel's size, exposure and loss gates have nothing to limit. What can still be
wrong is whether the agent may act at all, whether the facts are fresh, whether the venues are the vault's, whether the
call would succeed, and whether the profit is worth the gas. Those are the gates here; each reports PASSED or REFUSED
with its reason, and the arbitrage is approved only when none refuses.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from daruma_core.hashing import content_hash

BPS = 10_000


@dataclass(frozen=True)
class ArbPlan:
    """What the core's exact sizing produced (``execution/arb.py``), with the legs as the executor takes them."""

    asset: str
    buy_kind: int
    buy_pool: str
    buy_factory: str
    sell_kind: int
    sell_pool: str
    sell_factory: str
    amount_in: int
    asset_amount: int
    amount_back: int
    gross: int
    """Quote units gained before gas: ``amount_back - amount_in``, the floor the executor is sent."""


@dataclass(frozen=True)
class ArbFacts:
    """Everything the ruling reads, at one block."""

    chain_id: int
    vault: str
    executor: str
    agent: str
    block: int
    block_time: int
    now: int
    paused: bool
    entries_paused: bool
    agent_key: str
    agent_expiry: int
    mandate_expiry: int
    asset_listed: bool
    simulated: bool
    """The executor's call, estimated from the agent at this block, did not revert."""
    simulation_note: str
    gas_units: int
    gas_price_wei: int
    gas_quote: int
    """The gas in quote units: ``gas_units · gas_price_wei`` at the HSKSwap WHSK/USDT pool's price at this block."""
    plan: ArbPlan


@dataclass(frozen=True)
class ArbPolicy:
    max_age_s: int = 30
    gas_margin_bps: int = 5_000
    """The profit must exceed the gas by half again: a gas estimate is an estimate, and a thin profit is noise."""


@dataclass(frozen=True)
class ArbVerdict:
    gate: int
    name: str
    passed: bool
    reason: str


@dataclass(frozen=True)
class ArbRuling:
    facts_hash: str
    verdicts: tuple[ArbVerdict, ...]
    approved: bool
    binding: str
    """The first refusing gate's reason, or that every gate passed."""
    net: int
    """Quote units after gas: ``gross - gas_quote``."""
    policy: ArbPolicy
    ruling_id: str

    def plain(self) -> dict[str, Any]:
        return {
            "factsHash": self.facts_hash,
            "verdicts": [asdict(v) for v in self.verdicts],
            "approved": self.approved,
            "binding": self.binding,
            "net": self.net,
            "policy": asdict(self.policy),
            "rulingId": self.ruling_id,
        }


def arb_facts_plain(f: ArbFacts) -> dict[str, Any]:
    return asdict(f)


def arb_facts_hash(f: ArbFacts) -> str:
    return content_hash(arb_facts_plain(f))


def arb_facts_from_plain(d: dict[str, Any]) -> ArbFacts:
    return ArbFacts(**{**d, "plan": ArbPlan(**d["plan"])})


def rule_arb(f: ArbFacts, policy: ArbPolicy | None = None) -> ArbRuling:
    """Rule on one arbitrage. Every gate is evaluated; the first refusal is named."""
    p = policy or ArbPolicy()
    plan = f.plan
    age = f.now - f.block_time
    need = f.gas_quote + f.gas_quote * p.gas_margin_bps // BPS
    verdicts = (
        ArbVerdict(1, "halt", not f.paused and not f.entries_paused,
                   "the vault is halted" if f.paused else "the vault's entries are paused" if f.entries_paused
                   else "not halted"),
        ArbVerdict(2, "authority",
                   f.agent_key.lower() == f.agent.lower() and f.now <= f.agent_expiry and f.now <= f.mandate_expiry,
                   "the agent key is not the vault's" if f.agent_key.lower() != f.agent.lower()
                   else "the agent's appointment has ended" if f.now > f.agent_expiry
                   else "the mandate has ended" if f.now > f.mandate_expiry else "the vault's agent, in time"),
        ArbVerdict(3, "freshness", 0 <= age <= p.max_age_s,
                   f"facts {age} s old, at most {p.max_age_s} s"),
        ArbVerdict(4, "venues", f.asset_listed and f.executor != "" and plan.buy_pool != plan.sell_pool,
                   "the asset is not one the vault listed" if not f.asset_listed
                   else "no executor" if f.executor == "" else "two distinct venues for a listed asset"),
        ArbVerdict(5, "simulation", f.simulated, f.simulation_note),
        ArbVerdict(6, "edge", plan.gross > need and plan.gross > 0,
                   f"profit {plan.gross} against gas {f.gas_quote} with a {p.gas_margin_bps} bps margin ({need})"),
    )  # fmt: skip
    refused = next((v for v in verdicts if not v.passed), None)
    fh = arb_facts_hash(f)
    body = {
        "factsHash": fh,
        "verdicts": [asdict(v) for v in verdicts],
        "approved": refused is None,
        "net": plan.gross - f.gas_quote,
        "policy": asdict(p),
    }
    return ArbRuling(
        facts_hash=fh,
        verdicts=verdicts,
        approved=refused is None,
        binding=("every gate passes" if refused is None else f"gate {refused.gate} {refused.name}: {refused.reason}"),
        net=plan.gross - f.gas_quote,
        policy=p,
        ruling_id=content_hash(body),
    )


def arb_terms(f: ArbFacts, deadline: int) -> dict[str, Any]:
    """The gateway's ``arb`` terms for an approved plan: the floor is the exact expected profit (review L3)."""
    p = f.plan
    return {
        "kind": "arb",
        "arb": {
            "asset": p.asset,
            "buy": {"kind": p.buy_kind, "pool": p.buy_pool},
            "buyFactory": p.buy_factory,
            "sell": {"kind": p.sell_kind, "pool": p.sell_pool},
            "sellFactory": p.sell_factory,
            "amountIn": p.amount_in,
            "minProfit": p.gross,
            "deadline": deadline,
        },
    }
