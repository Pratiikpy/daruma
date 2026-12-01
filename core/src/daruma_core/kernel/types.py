"""The kernel's records: what it is asked, what it knows, and what it rules.

Shaped after t2-sentiment-agent's ``KernelRuling`` (``types.py`` 1223-1313): the ruling checks its own invariant when
it is built, so no code path can produce an approved trade larger than the proposal or on the other side, a ruling
below a ceiling it reports, or a narrowed trade without the gate that narrowed it. Daruma trades one listed pool at a
time, long only: a buy spends the quote token and adds to the position, a sell spends the asset and reduces it, so
"the other side" can only be reached by a new proposal, never by the kernel.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal
from enum import StrEnum

from daruma_core.chain.pricing import PositionView
from daruma_core.chain.vault import Mandate, PoolConfig
from daruma_core.hashing import content_hash
from daruma_core.risk.calibration import Prediction
from daruma_core.risk.circuit import Activation


class KernelError(ValueError):
    """A ruling that would break the kernel's invariant, or a proposal the kernel cannot read."""


@dataclass(frozen=True)
class Proposal:
    """One trade the planner asks for, before any decision is committed."""

    pool: str
    buy: bool
    amount_in: int
    """Exact base units of the token spent: the quote token for a buy, the asset for a sell."""
    prob_bps: int
    """The stated probability that the trade's claim holds, which the decision will commit to."""
    edge_bps: int
    """Expected gain after the pool fee, before gas, in basis points of the notional (the planner's estimate)."""
    from_model: bool
    """Whether a model view asked for it (bounded by the leash) or the rules baseline did."""
    reason: str


@dataclass(frozen=True)
class VaultFacts:
    """The vault's state at the facts' block, read from its views."""

    chain_id: int
    vault: str
    quote_token: str
    mandate: Mandate
    mandate_hash_on_chain: str
    paused: bool
    entries_paused: bool
    entries_paused_reason: str
    agent: str
    agent_expiry: int
    agent_budget_quote: int
    agent_spent_quote: int
    day: int
    day_notional: int
    day_cost: int
    day_trades: int
    last_trade_at: int
    day_start_nav: int
    hwm_nav: int
    loss_day: int
    ladder_step: int
    ladder_until: int
    """When the ladder's current step lifts, seconds (``riskState`` ``stepUntil``)."""
    last_heartbeat: int
    nav: int
    quote_balance: int
    asset_balance: int
    position: PositionView
    size_tier_bps: int


@dataclass(frozen=True)
class PoolFacts:
    """The pool, its listing, and the world reference for it, at the facts' block."""

    config: PoolConfig
    twap_tick: int | None
    """Mean tick over ``twap_window`` seconds, or None when the pool's history is too short."""
    twap_window: int
    spot_tick: int
    spot_sqrt: int
    liquidity: int
    unlocked: bool
    code_unchanged: bool
    """The router and the asset still run the code they were listed with (``TradeGates.checkCode``)."""
    token_certified: bool
    """The asset passed the token safety check (PRD P11)."""
    ref_tick: int
    ref_fresh: bool
    ref_age_s: int


@dataclass(frozen=True)
class QuoteFacts:
    """The quoter's answer for the proposal's exact input, and what sending it costs."""

    amount_out: int
    impact_bps: int
    sqrt_price_after: int
    """The pool's price after the quoted swap (QuoterV2's ``sqrtPriceX96After``): what the vault's price limit caps."""
    age_s: int
    gas_units: int
    gas_price_wei: int
    gas_cost_quote: int | None
    """Gas for the whole decision (commit, reveal, swap) valued in the quote token at the TWAP of the pool that prices
    HSK; None when that pool has no TWAP, so the gas cannot be valued and gate 12 says so (it never falls back to the
    pool's spot price)."""


class SimulationStage(StrEnum):
    QUOTE = "QUOTE"
    """Before the decision is committed: the swap simulated through HSKSwap's quoter (an ``eth_call``). The vault's
    ``checkTrade`` cannot run yet, because it needs the revealed decision."""
    VAULT = "VAULT"
    """After the decision is revealed: the vault's own ``checkTrade`` for the exact trade, as the agent."""


@dataclass(frozen=True)
class Simulation:
    """A simulation of the proposed trade at the facts' block."""

    passed: bool
    revert: str | None
    vault_min_out: int
    """The vault's strictest floor for this trade (``Plan.minOut``), when the vault was asked; else 0."""
    stage: SimulationStage = SimulationStage.QUOTE


@dataclass(frozen=True)
class Protection:
    """A protection in force, with why and until when (freqtrade's protections, PRD P6)."""

    name: str
    reason: str
    until: int
    asset: str | None = None
    """The asset it holds back; None for every asset (freqtrade's global stop)."""


@dataclass(frozen=True)
class Leash:
    """The bound on what a model view may add above the rules baseline (PRD P19)."""

    baseline_asset_bps: int
    """The asset weight the rules baseline holds now."""
    tilt_bps: int
    """How far above the baseline a model view may take the asset weight."""
    downtrend: bool
    """In a downtrend the tilt is halved."""


@dataclass(frozen=True)
class Policy:
    """Daruma's own limits, tighter than the vault's and never looser: the kernel takes the stricter of the two."""

    max_snapshot_age_s: int = 30
    max_quote_age_s: int = 60
    max_reference_age_s: int = 30
    max_trades_per_day: int = 4
    max_consecutive_rejections: int = 5
    owner_approval_above_quote: int = 0
    """Buys above this many quote units need the owner's approval of the exact terms (0: never)."""
    deadline_s: int = 300
    """A committed trade's deadline, in seconds after the facts it was ruled on. The vault takes a swap only while its
    deadline is at most 120 s ahead (``TradeGates.MAX_DEADLINE_AHEAD``), so the swap may go from 180 s to 300 s after
    them. Measured on testnet, 2026-12-01, with every read paced: the commit landed 61 s after the facts, the reveal and
    the reference write took 89 s more, the swap's facts 23 s; at 110 s and at 180 s the swap lapsed. The vault sets the
    swap's floor again when it runs, so the later window cannot trade below it. The book keeps a commitment 600 s."""
    fee_ceiling_wei: int = 2 * 10**18
    """The most any one approval's fee ceiling may be. Each approval's own ceiling is sized for its kind from measured
    gas and the base fee when it is made (``daruma_core.costs.fee_ceiling_wei``, F12); this caps it."""
    gas_share_max_bps: int = 200
    """Most gas may take of a buy's notional."""


@dataclass(frozen=True)
class Facts:
    """Everything the kernel rules on, at one block. Supplied whole; the kernel fetches nothing."""

    block_number: int
    block_hash: str
    now: int
    snapshot_age_s: int
    vault: VaultFacts
    pool: PoolFacts
    quote: QuoteFacts | None
    simulation: Simulation | None
    breaker: Activation
    drawdown: Decimal
    """Off-chain drawdown from the high-water mark, as ARGUS's breaker measures it."""
    engine_halted: str | None
    protections: tuple[Protection, ...]
    consecutive_rejections: int
    leash: Leash
    predictions: tuple[Prediction, ...]
    """Settled decisions with their stated probabilities: what calibration-gated sizing reads."""
    payoff: Decimal
    """Gain over loss of the decision's claim, for Kelly sizing."""
    owner_approved: str | None
    """The content hash of the exact terms the owner approved, if any."""
    policy: Policy = field(default_factory=Policy)


class GateStatus(StrEnum):
    PASSED = "PASSED"
    FIRED = "FIRED"
    """Its ceiling is below the request: it narrowed or refused the trade."""
    NOT_EVALUATED = "NOT_EVALUATED"
    """An input was missing. Treated as a refusal of the increase, never as a pass."""
    NOT_APPLICABLE = "NOT_APPLICABLE"


@dataclass(frozen=True)
class GateVerdict:
    gate: int
    name: str
    status: GateStatus
    ceiling: int | None
    """The most this gate allows, in the proposal's input units; None when it does not bind at all."""
    reason: str
    until: int | None = None
    """When a protection that refused this trade ends, if it ends on its own."""


@dataclass(frozen=True)
class Ruling:
    """The kernel's answer: every gate's verdict, the binding one, and the amount it approves."""

    proposal: Proposal
    verdicts: tuple[GateVerdict, ...]
    approved_amount_in: int
    binding_gate: int | None
    binding_reason: str
    facts_hash: str
    ruling_id: str = ""

    def __post_init__(self) -> None:
        p = self.proposal
        if self.approved_amount_in < 0:
            raise KernelError("a ruling cannot approve a negative amount")
        if self.approved_amount_in > p.amount_in:
            raise KernelError("a ruling cannot approve more than was proposed")
        for v in self.verdicts:
            if v.ceiling is not None and self.approved_amount_in > v.ceiling:
                raise KernelError(f"gate {v.gate} allows {v.ceiling}, the ruling approves {self.approved_amount_in}")
        if self.approved_amount_in < p.amount_in and self.binding_gate is None:
            raise KernelError("a narrowed ruling must name the gate that narrowed it")
        if self.binding_gate is not None and self.binding_gate not in {v.gate for v in self.verdicts}:
            raise KernelError("the binding gate is not among the verdicts")
        numbers = [v.gate for v in self.verdicts]
        if numbers != sorted(numbers):
            raise KernelError("verdicts must be in gate order")

    @property
    def approved(self) -> bool:
        return self.approved_amount_in > 0

    def sealed(self) -> Ruling:
        """The same ruling with its id: the content hash of everything else."""
        return Ruling(
            proposal=self.proposal,
            verdicts=self.verdicts,
            approved_amount_in=self.approved_amount_in,
            binding_gate=self.binding_gate,
            binding_reason=self.binding_reason,
            facts_hash=self.facts_hash,
            ruling_id=content_hash({**_body(self), "ruling_id": ""}),
        )

    def verify(self) -> None:
        if self.ruling_id != content_hash({**_body(self), "ruling_id": ""}):
            raise KernelError("the ruling id is not the hash of the ruling")


def _body(r: Ruling) -> dict[str, object]:
    return {
        "proposal": r.proposal,
        "verdicts": r.verdicts,
        "approved_amount_in": r.approved_amount_in,
        "binding_gate": r.binding_gate,
        "binding_reason": r.binding_reason,
        "facts_hash": r.facts_hash,
    }
