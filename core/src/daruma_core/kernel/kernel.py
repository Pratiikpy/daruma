"""The risk kernel: every gate on every ruling, the smallest ceiling binds, and the result can only narrow.

Lifted from t2-sentiment-agent's ``RiskKernel.rule`` (evaluate all, bind the minimum, re-check against every ceiling,
seal with a content hash) and ARGUS's constitution, which replaced a first-to-bind chain after a gate that bound
early hid the one that would have refused (``risk/constitution.py`` 305-327). ``protective`` is T2's ``protective``
fitted to the vault: with the model off it finds the exits the vault's ``stopReason`` has reached, so the agent sells
before a stranger has to.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any

from daruma_core.chain.pricing import ExitRules as _ExitRules
from daruma_core.chain.pricing import StopReason, stop_reason
from daruma_core.hashing import content_hash
from daruma_core.kernel.gates import GATES, g12_edge
from daruma_core.kernel.types import Facts, GateStatus, GateVerdict, KernelError, Proposal, Ruling


def facts_plain(f: Facts) -> dict[str, Any]:
    """The facts as the record holds them, with the stated probabilities written exactly (they are floats in ARGUS)."""
    plain: dict[str, Any] = {
        name: getattr(f, name) for name in f.__dataclass_fields__ if name not in {"predictions", "drawdown", "payoff"}
    }
    plain["predictions"] = [[repr(x.confidence), x.correct] for x in f.predictions]
    plain["drawdown"] = str(f.drawdown)
    plain["payoff"] = str(f.payoff)
    return plain


def facts_hash(f: Facts) -> str:
    """The content hash of the facts: what a ruling names, and what its snapshot entry in the record hashes to."""
    return content_hash(facts_plain(f))


def rule(p: Proposal, f: Facts) -> Ruling:
    """Rule on one proposal. Never raises for bad market data: a gate that cannot compute reports so and refuses."""
    if p.amount_in <= 0:
        raise KernelError("a proposal must spend a positive amount (ZeroAmount)")
    if not 0 <= p.prob_bps <= 10_000:
        raise KernelError("a stated probability is between 0 and 10,000 bps")
    verdicts = tuple(g(p, f) for g in GATES)
    binding = min(
        (v for v in verdicts if v.ceiling is not None and v.ceiling < p.amount_in),
        key=lambda v: (v.ceiling, v.gate),
        default=None,
    )
    approved = p.amount_in if binding is None else max(0, binding.ceiling or 0)
    # gas is a floor, not a ceiling: a trade narrowed by another gate is judged again for its edge and gas share at the
    # amount it would actually spend, and refused if it fails there (F9: the gas gate was judging the request only)
    if 0 < approved < p.amount_in:
        at_size = g12_edge(replace(p, amount_in=approved), f)
        if at_size.ceiling == 0:
            narrowed = GateVerdict(12, "edge", at_size.status, 0,
                                   f"at the narrowed {approved}: {at_size.reason}")  # fmt: skip
            verdicts = tuple(narrowed if v.gate == 12 else v for v in verdicts)
            binding, approved = narrowed, 0
    if binding is None:
        reason = "every gate allows the whole proposal"
    else:
        also = [f"gate {v.gate} {v.name} ({v.ceiling})" for v in verdicts if v is not binding and v.ceiling is not None
                and v.ceiling < p.amount_in]  # fmt: skip
        reason = f"gate {binding.gate} {binding.name}: {binding.reason}" + (
            f"; also below the request: {', '.join(also)}" if also else ""
        )
    ruling = Ruling(
        proposal=p,
        verdicts=verdicts,
        approved_amount_in=approved,
        binding_gate=None if binding is None else binding.gate,
        binding_reason=reason,
        facts_hash=facts_hash(f),
    )
    return ruling.sealed()


def replay(p: Proposal, f: Facts, ruling: Ruling) -> None:
    """Rule again on the recorded inputs and require the same ruling, to the hash (PRD P3, F54)."""
    again = rule(p, f)
    if again.ruling_id != ruling.ruling_id:
        raise KernelError(f"replay differs: {again.ruling_id} against the recorded {ruling.ruling_id}")


def clipped(r: Ruling) -> bool:
    """Whether the kernel narrowed or refused the proposal: what the decision page shows as a clip (PRD P19)."""
    return r.approved_amount_in < r.proposal.amount_in


@dataclass(frozen=True)
class Exit:
    """An exit the vault's rules have reached: ``stopOut(asset, max_slice_in)``, which sells at the mandate's exit
    band rather than at the trading floor. Through ``swap`` an exit in a fast fall would meet the floor of a TWAP
    that has not caught up, and be refused; ``stopOut`` exists for that case, and the agent may call it like anyone.

    ``ready`` says whether the vault would accept the call from the agent now (``VaultLedger.stopOut``): the world
    price fresh and within the exit band of the TWAP, and spot within the band of the TWAP. When it is not, ``why_not``
    names the condition; the owner's ``ownerExit`` is the remaining path."""

    reason: StopReason
    asset: str
    max_slice_in: int
    ready: bool
    why_not: str


def exit_rules(f: Facts) -> _ExitRules:
    m = f.vault.mandate
    return _ExitRules(
        stop_loss_bps=m.stop_loss_bps,
        trailing_bps=m.trailing_bps,
        max_holding=m.max_holding,
        take_profit_bps=m.take_profit_bps,
        heartbeat_timeout=m.heartbeat_timeout,
        close_on_halt=m.close_on_halt,
    )


def protective(f: Facts) -> Exit | None:
    """With the model off: the exit the vault's ``stopReason`` has reached for the held position, if any, and whether
    the vault would take ``stopOut`` from the agent now. None when nothing is due or the TWAP cannot be read."""
    pos = f.vault.position
    pool = f.pool
    if pos.qty == 0 or pool.twap_tick is None:
        return None
    why = stop_reason(
        exit_rules(f),
        pos,
        asset_is_token0=pool.config.asset_is_token0,
        twap_tick=pool.twap_tick,
        spot_sqrt=pool.spot_sqrt,
        ladder_step=f.vault.ladder_step,
        agent=f.vault.agent,
        last_heartbeat=f.vault.last_heartbeat,
        now=f.now,
    )
    if why is StopReason.NONE:
        return None
    band = f.vault.mandate.exit_slip_bps
    why_not = ""
    if not pool.ref_fresh:
        why_not = "the world price is stale (ReferenceStale)"
    elif abs(pool.twap_tick - pool.ref_tick) > band:
        why_not = f"the TWAP is {pool.twap_tick - pool.ref_tick} ticks from the world price (PoolOffReference)"
    elif abs(pool.spot_tick - pool.twap_tick) > band:
        why_not = f"spot is {pool.spot_tick - pool.twap_tick} ticks from the TWAP (SpotOffAnchor)"
    return Exit(reason=why, asset=pool.config.asset, max_slice_in=pos.qty, ready=why_not == "", why_not=why_not)


def exit_terms(e: Exit) -> dict[str, object]:
    """The call for an exit, for the minter (``approval.approve``)."""
    return {"kind": "stopOut", "asset": e.asset, "maxSliceIn": e.max_slice_in}


def status_counts(r: Ruling) -> dict[str, int]:
    out: dict[str, int] = {s.value: 0 for s in GateStatus}
    for v in r.verdicts:
        out[v.status.value] += 1
    return out


__all__ = [
    "Exit",
    "clipped",
    "exit_terms",
    "facts_hash",
    "facts_plain",
    "protective",
    "replay",
    "rule",
    "status_counts",
]
