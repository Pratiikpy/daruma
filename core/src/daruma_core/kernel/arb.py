"""The kernel's ruling on an arbitrage (PRD T3, AR4): a short list of gates, every one evaluated, sealed with a content
hash and replayable from the facts it names, as the trade kernel's rulings are.

An arbitrage through ``ArbExecutor`` never spends the vault's money: it takes the asset on credit and repays inside one
transaction, or reverts. So the trade kernel's size, exposure and loss gates have nothing to limit. What can still be
wrong is whether the agent may act at all, whether the facts are fresh, whether the venues are the vault's, whether the
call would succeed, whether the profit is worth the gas, and whether one just failed. Those are the gates here; each
reports PASSED or REFUSED with its reason, and the arbitrage is approved only when none refuses.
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
    last_revert_at: int
    """When the agent's last arbitrage failed on chain (unix seconds, from the record), or 0 when none has."""
    plan: ArbPlan
    fee_cap_wei: int | None = None
    """The most the agent's engine may spend sending it at this block (AR6): its gas limit (the estimate with 25%
    headroom, ``gateway/src/engine/fees.ts``) times its first fee cap (the next base fee after six full blocks of
    growth, plus the clamped median tip). None in facts recorded before this was measured: their rulings had no fee
    gate and replay without one."""


@dataclass(frozen=True)
class ArbPolicy:
    max_age_s: int = 30
    max_fee_ceiling_wei: int = 10**17
    """The trade kernel's own ceiling (``Policy.fee_ceiling_wei``): an arbitrage never pays more than a trade may."""
    gas_margin_bps: int = 5_000
    """The profit must exceed the gas by half again: a gas estimate is an estimate, and a thin profit is noise."""
    revert_cooldown_s: int = 600
    """After an arbitrage fails on chain, none is sent for this long: a gap that vanishes between the ruling and the
    block (someone took it first) costs gas each time, and a repeat would only pay it again."""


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
    fee_ceiling_wei: int
    """The most the agent's engine may pay in fees for it, bumps included: the profit at the ruling's gas price,
    less the margin, so no replacement fee can turn a completed arbitrage into a loss (review M2)."""
    policy: ArbPolicy
    ruling_id: str

    def plain(self) -> dict[str, Any]:
        return {
            "factsHash": self.facts_hash,
            "verdicts": [asdict(v) for v in self.verdicts],
            "approved": self.approved,
            "binding": self.binding,
            "net": self.net,
            "feeCeilingWei": self.fee_ceiling_wei,
            "policy": asdict(self.policy),
            "rulingId": self.ruling_id,
        }


def arb_facts_plain(f: ArbFacts) -> dict[str, Any]:
    d = asdict(f)
    if f.fee_cap_wei is None:  # facts from before AR6 hash as they were recorded
        del d["fee_cap_wei"]
    return d


def arb_facts_hash(f: ArbFacts) -> str:
    return content_hash(arb_facts_plain(f))


def arb_facts_from_plain(d: dict[str, Any]) -> ArbFacts:
    return ArbFacts(**{**d, "plan": ArbPlan(**d["plan"])})


def fee_verdict(f: ArbFacts, ceiling: int) -> ArbVerdict:
    """Gate 8 (AR6): the engine refuses to send a transaction whose worst first fee is above the approval's ceiling,
    so a ruling that approved one only spent a nonce on a cancel (testnet, X9, 2026-12-02). Refused here instead."""
    cap = f.fee_cap_wei or 0
    return ArbVerdict(8, "fee", 0 < cap <= ceiling,
                      "the engine's fee could not be bounded" if cap <= 0
                      else f"the engine may need {cap} wei of fees; the profit allows {ceiling} wei")  # fmt: skip


def rule_arb(f: ArbFacts, policy: ArbPolicy | None = None) -> ArbRuling:
    """Rule on one arbitrage. Every gate is evaluated; the first refusal is named."""
    p = policy or ArbPolicy()
    plan = f.plan
    age = f.now - f.block_time
    need = f.gas_quote + f.gas_quote * p.gas_margin_bps // BPS
    verdicts: tuple[ArbVerdict, ...] = (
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
        ArbVerdict(6, "edge", plan.gross > need and plan.gross > 0 and f.gas_quote > 0,
                   "the gas is not priced (a price of zero is never free gas)" if f.gas_quote <= 0
                   else f"profit {plan.gross} against gas {f.gas_quote} with a {p.gas_margin_bps} bps margin ({need})"),
        ArbVerdict(7, "cooldown", f.last_revert_at == 0 or f.now - f.last_revert_at >= p.revert_cooldown_s,
                   "no arbitrage has failed" if f.last_revert_at == 0
                   else f"the last failed {f.now - f.last_revert_at} s ago, at least {p.revert_cooldown_s} s"),
    )  # fmt: skip
    ceiling = fee_ceiling(f, p)
    if f.fee_cap_wei is not None:
        verdicts = (*verdicts, fee_verdict(f, ceiling))
    refused = next((v for v in verdicts if not v.passed), None)
    fh = arb_facts_hash(f)
    body = {
        "factsHash": fh,
        "verdicts": [asdict(v) for v in verdicts],
        "approved": refused is None,
        "net": plan.gross - f.gas_quote,
        "feeCeilingWei": ceiling,
        "policy": asdict(p),
    }
    return ArbRuling(
        facts_hash=fh,
        verdicts=verdicts,
        approved=refused is None,
        binding=("every gate passes" if refused is None else f"gate {refused.gate} {refused.name}: {refused.reason}"),
        net=plan.gross - f.gas_quote,
        fee_ceiling_wei=ceiling,
        policy=p,
        ruling_id=content_hash(body),
    )


def fee_ceiling(f: ArbFacts, p: ArbPolicy) -> int:
    """The gross profit in wei of HSK at the ruling's own price (``gas_units · gas_price_wei`` is worth ``gas_quote``),
    less the margin, never above the kernel's ceiling and never below one wei. With no gas priced there is no rate to
    convert by, and the arbitrage is refused by its edge gate before any fee matters."""
    if f.gas_quote <= 0 or f.gas_units <= 0 or f.gas_price_wei <= 0 or f.plan.gross <= 0:
        return 1
    wei = f.plan.gross * f.gas_units * f.gas_price_wei * BPS // (f.gas_quote * (BPS + p.gas_margin_bps))
    return max(1, min(p.max_fee_ceiling_wei, wei))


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
