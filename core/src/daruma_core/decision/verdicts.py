"""The verdict vocabulary Daruma's risk circuit speaks, and the rule that a constraint may only reduce a trade.

Adapted from ARGUS (Prateek's earlier trading desk, credited in the README). In Daruma only :class:`Verdict` is used:
the circuit breaker (``risk/circuit.py``) reports each check as one of its values. The rest of the module is the
vocabulary's original companions, kept whole and tested: :func:`apply_constraint`, which lets a constraint shrink,
delay or refuse a trade but never create one, flip its side or enlarge it; and :func:`m_of_k` and
:func:`agreement_ladder`, an m-of-K agreement rule for a panel of signals (after ``google-research/goemotions``,
Apache-2.0). Daruma's agent has no analyst panel, so nothing here decides a trade; the kernel's gates do
(``kernel/gates.py``).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from decimal import Decimal
from enum import StrEnum
from typing import Final, Literal, Protocol


class Verdict(StrEnum):
    """What the LLM decided. Seven outcomes, because a direction alone is not a decision."""

    TRADE = "trade"
    REDUCE = "reduce"
    HEDGE = "hedge"
    DELAY = "delay"
    NO_TRADE = "no_trade"
    """Evidence was adequate and the answer is no."""

    HUMAN_REVIEW = "human_review"
    DATA_INSUFFICIENT = "data_insufficient"
    """Evidence was **inadequate**. Distinct from NO_TRADE on purpose.

    Conflating the two hides the system's most important failure mode: an agent that cannot tell
    "I looked and the answer is no" from "I could not see" will confidently do the wrong thing the
    moment its data breaks. Level 1 failures land here and nowhere else.
    """

    @property
    def opens_exposure(self) -> bool:
        """Creates *new* risk. Drives the invalidation requirement and the risk checks."""
        return self in {Verdict.TRADE, Verdict.HEDGE}

    @property
    def carries_quantity(self) -> bool:
        """Acts with a size — which is not the same as opening exposure.

        REDUCE is the case that makes this distinction necessary. It lowers risk rather than
        creating it, but "reduce" without a quantity is not an instruction, it is a sentiment.
        A live run caught exactly this: the model returned REDUCE with a size and an earlier
        version of this code silently zeroed it, turning a real decision into a no-op.
        """
        return self in {Verdict.TRADE, Verdict.HEDGE, Verdict.REDUCE}

    @property
    def is_abstention(self) -> bool:
        """Abstentions are scored economically, not assumed good — see Abstention Value."""
        return self in {Verdict.NO_TRADE, Verdict.DELAY, Verdict.DATA_INSUFFICIENT}


class ConstitutionVerdict(StrEnum):
    """What the risk layer did to the LLM's decision. Every one of these is a *reduction*."""

    ALLOW = "allow"
    RESIZE = "resize"
    REQUIRE_HEDGE = "require_hedge"
    DELAY = "delay"
    REJECT = "reject"
    FLATTEN = "flatten"
    """Close existing exposure. The one verdict that can act without an LLM proposal —
    and it can only ever reduce the book toward zero."""


class ConstitutionViolation(RuntimeError):
    """The Constitution attempted something outside its authority.

    This is an internal invariant breach, not a risk event: it means the risk layer tried to act
    like a trader. It must be impossible, and if it ever fires the system halts rather than trades.
    """


class Side(StrEnum):
    BUY = "buy"
    SELL = "sell"


@dataclass(frozen=True, slots=True)
class Intent:
    """A proposed action. Produced by the LLM; narrowed, never authored, by the Constitution."""

    symbol: str
    side: Side
    quantity: Decimal
    verdict: Verdict
    stated_confidence: float
    thesis: str
    invalidation: tuple[str, ...] = ()
    """What would make this thesis wrong. Mandatory for any intent that opens exposure —
    a position with no falsifier cannot be monitored, only hoped over."""

    required_hedge: tuple[str, ...] = ()

    lean: str = "none"
    """The direction the desk would take if forced, stated even when it declines to trade.

    **This exists because the desk had no gradeable directional view and we proved it rather than
    assuming it.** `side` is a required field of the decision contract, so it looked like a view;
    measured over the 53 settled abstentions carrying a counterfactual it was **BUY in all 53**,
    directionally right 3.8% of the time against a base rate of up-moves of exactly 3.8%. A field
    that agrees with the base rate to the decimal carries no information: on a decision it has
    declined to make, the model fills `side` in because the schema demands it.

    An abstention says the edge does not clear the hurdle. It does not say the desk has no view
    about direction, and the hurdle frontier put a number on why that matters: trading beats
    abstaining at 56% directional accuracy, and nothing on record says whether this desk clears it.
    The lean costs no risk and makes the question answerable. ``none`` is a legitimate answer and
    means the direction genuinely cannot be called.
    """

    lean_confidence: float = 0.0

    def __post_init__(self) -> None:
        if self.quantity < 0:
            raise ValueError("quantity may not be negative")
        if not 0.0 <= self.stated_confidence <= 1.0:
            raise ValueError("stated_confidence must lie in [0, 1]")
        if self.verdict.carries_quantity and self.quantity <= 0:
            raise ValueError(f"{self.verdict} requires a positive quantity")
        if self.verdict.opens_exposure and not self.invalidation:
            raise ValueError(
                f"{self.verdict} requires at least one invalidation condition: a position "
                f"whose thesis cannot be falsified cannot be monitored, only hoped over"
            )
        if not self.thesis.strip():
            raise ValueError("an intent must carry a thesis")


@dataclass(frozen=True, slots=True)
class ConstitutionRuling:
    """The risk layer's response, with the binding constraint named.

    ``reason`` is machine-readable on purpose: "which constraint bound, how often" is the evidence
    that the risk layer does real work, and free text cannot be aggregated.
    """

    verdict: ConstitutionVerdict
    binding_constraint: str
    reason: str
    resulting_intent: Intent

    def authorise(self, order: Submittable) -> Authorised:
        """Mint the capability that lets an order reach :meth:`OrderBook.submit`.

        The only way to construct an :class:`Authorised`, anywhere. See its docstring for why that
        matters. Raises rather than returning a refusal, because a caller that ignores a returned
        ``None`` is exactly the failure this replaces.
        """
        if self.verdict is ConstitutionVerdict.REJECT:
            raise ConstitutionViolation(
                f"{order.symbol}: the Constitution returned REJECT ({self.binding_constraint}); "
                f"a rejected ruling cannot authorise an order"
            )
        intent = self.resulting_intent
        if order.symbol != intent.symbol:
            raise ConstitutionViolation(f"authorisation is for {intent.symbol}, order is for {order.symbol}")
        if order.side.strip().lower() != str(intent.side).strip().lower():
            raise ConstitutionViolation(
                f"{order.symbol}: the Constitution approved {intent.side}, the order says {order.side}"
            )
        if order.quantity != intent.quantity:
            raise ConstitutionViolation(
                f"{order.symbol}: the Constitution approved quantity {intent.quantity}, the order "
                f"carries {order.quantity} — an authorisation is for a size, not a direction"
            )
        return Authorised(order, self, _token=_AUTHORISATION)


class Submittable(Protocol):
    """The parts of an order this module needs to check an authorisation against.

    A structural type rather than an import of :class:`argus.execution.orders.Order`, so the
    decision layer stays free of the execution layer. Execution obeys decision; the dependency runs
    that way and not the other.
    """

    @property
    def symbol(self) -> str: ...
    @property
    def side(self) -> str: ...
    @property
    def quantity(self) -> Decimal: ...


_AUTHORISATION: Final = object()
"""The capability. Module-private, held by nothing outside this file.

An object identity rather than a string or a flag, because a string can be guessed, copied out of a
traceback, or arrived at by accident; a private object cannot be obtained without already having a
reference to it, and the only code holding one is :meth:`ConstitutionRuling.authorise`."""


def _content(order: Submittable) -> tuple[str, str, Decimal]:
    """What an authorisation binds: symbol, side and quantity, as :meth:`ConstitutionRuling.
    authorise` compares them."""
    return (order.symbol, order.side.strip().lower(), order.quantity)


class Authorised:
    """An order the Constitution actually approved. Unconstructable by hand.

    **The asymmetry used to be true only because every caller remembered to check.** The invariants
    — never increase, never reverse a side, never turn an abstention into a trade — are enforced in
    :func:`apply_constraint` and proved across 2,177,280 swept states, and all of that binds only if
    you go *through* ``apply_constraint``. Nothing forced you to. ``OrderBook.submit`` accepted a
    bare ``Order``, and two call sites in this repository already built one and submitted it having
    never consulted the Constitution at all. A new code path that forgot the check was a naked
    directional order, and the sweep would not have caught it, because the sweep drives
    ``ConstitutionPolicy`` and not ``OrderBook``.

    So the check moved from discipline into the type system. ``submit`` now accepts only this, this
    can only be minted by :meth:`ConstitutionRuling.authorise`, and that method holds the sole
    reference to a module-private sentinel. Forgetting the Constitution is no longer a bug that
    reaches the venue; it is a ``TypeError`` at the call site.

    **And the authorisation is bound to the content, not merely to the act.** ``authorise`` refuses
    unless the order's symbol, side and quantity match the ruling's ``resulting_intent`` exactly.
    That is deliberately stricter than a token alone: on 2026-09-20 this project found two live
    ledger rows recording ``quantity: 1`` against a ruling of ``quantity_after: 0``. A bare
    capability would have waved those through, because a ruling *was* obtained — it simply was not
    the one the order carried.

    Read from Ritapossible/Ballast's ``ballast/enforcer.py``, which is where the pattern was taken
    from: a module-private ``_ADMISSION`` sentinel, an ``Admitted`` whose ``__init__`` raises unless
    it is handed that object, and an executor that accepts nothing else. What is added here is the
    content binding above, and the fact that the same property is asserted inside the whole-domain
    sweep rather than only in unit tests.

    **And the binding holds until the send, not only at the mint (2026-09-28).** ``Order`` is
    mutable — it carries its own state history — so an order could be authorised and then edited:
    ``authorised.order.quantity = ...`` between the ruling and the venue, and nothing checked again.
    OpenTofu closes the same gap for infrastructure: ``tofu apply plan.tfplan`` executes exactly the
    saved plan and refuses when the state it was computed against has changed
    (``internal/backend/local/backend_local.go:380-396``, MPL-2.0, pattern only;
    research/harvest/29-opentofu-plan.md). Here the symbol, side and quantity are pinned when the
    capability is minted, :meth:`verify` re-checks them, and both doors to a venue —
    ``OrderBook.submit`` and ``BitgetTradingClient.place_order`` — call it before anything leaves.
    ``order`` and ``ruling`` are read-only, so the capability cannot be re-pointed at another order.
    """

    __slots__ = ("_order", "_pinned", "_ruling")

    def __init__(self, order: Submittable, ruling: ConstitutionRuling, *, _token: object) -> None:
        if _token is not _AUTHORISATION:
            raise ConstitutionViolation(
                "an Authorised order cannot be constructed directly; it is minted only by "
                "ConstitutionRuling.authorise(), which is the whole point of the type"
            )
        self._order = order
        self._ruling = ruling
        self._pinned = _content(order)

    @property
    def order(self) -> Submittable:
        return self._order

    @property
    def ruling(self) -> ConstitutionRuling:
        return self._ruling

    def verify(self) -> None:
        """Raise unless the order still says what the Constitution approved."""
        now = _content(self._order)
        if now != self._pinned:
            raise ConstitutionViolation(
                f"{self._pinned[0]}: the order changed after it was authorised "
                f"(approved {self._pinned[1]} {self._pinned[2]}, now {now[1]} {now[2]} on "
                f"{now[0]}); send what was reviewed or rule on it again"
            )

    def __repr__(self) -> str:
        return f"Authorised({self.order.symbol} {self.order.side} {self.order.quantity} under {self.ruling.verdict})"


def apply_constraint(
    original: Intent,
    *,
    verdict: ConstitutionVerdict,
    binding_constraint: str,
    reason: str,
    resized_quantity: Decimal | None = None,
    required_hedge: tuple[str, ...] = (),
) -> ConstitutionRuling:
    """Narrow an intent, and refuse structurally to do anything else.

    Every guard below exists because its absence would let the risk layer author an economic
    decision, which would make the LLM a narrator and fail Track 2's positioning rule. These are
    invariants, not policy — violating one is a bug, so it raises rather than logs.
    """
    if verdict is ConstitutionVerdict.ALLOW:
        if resized_quantity is not None and resized_quantity != original.quantity:
            raise ConstitutionViolation("ALLOW cannot change quantity; use RESIZE")
        return ConstitutionRuling(verdict, binding_constraint, reason, original)

    if verdict is ConstitutionVerdict.RESIZE:
        if resized_quantity is None:
            raise ConstitutionViolation("RESIZE requires a resized_quantity")
        if resized_quantity > original.quantity:
            raise ConstitutionViolation(
                f"RESIZE may only reduce: {resized_quantity} > {original.quantity}. The "
                f"Constitution cannot size a position up — that would make it the trader."
            )
        if resized_quantity <= 0:
            raise ConstitutionViolation("RESIZE to zero or below must be expressed as REJECT")
        narrowed = _replace_quantity(original, resized_quantity)
        return ConstitutionRuling(verdict, binding_constraint, reason, narrowed)

    if verdict is ConstitutionVerdict.REQUIRE_HEDGE:
        if not required_hedge:
            raise ConstitutionViolation("REQUIRE_HEDGE must name at least one hedge instrument")
        qty = original.quantity if resized_quantity is None else resized_quantity
        if qty > original.quantity:
            raise ConstitutionViolation("REQUIRE_HEDGE may not increase quantity")
        narrowed = _replace_quantity(original, qty, required_hedge=required_hedge)
        return ConstitutionRuling(verdict, binding_constraint, reason, narrowed)

    if verdict is ConstitutionVerdict.DELAY:
        delayed = _replace_verdict(original, Verdict.DELAY)
        return ConstitutionRuling(verdict, binding_constraint, reason, delayed)

    if verdict is ConstitutionVerdict.REJECT:
        rejected = _replace_verdict(original, Verdict.NO_TRADE, quantity=Decimal("0"))
        return ConstitutionRuling(verdict, binding_constraint, reason, rejected)

    if verdict is ConstitutionVerdict.FLATTEN:
        # The only verdict that acts without an LLM proposal, and it can only move the book
        # toward zero. It never opens new exposure.
        flat = _replace_verdict(original, Verdict.REDUCE)
        return ConstitutionRuling(verdict, binding_constraint, reason, flat)

    raise ConstitutionViolation(f"unhandled constitution verdict: {verdict}")


Direction = Literal["up", "down"]

UP_SIGNALS: Final = frozenset({"bullish", "long", "buy", "positive"})
DOWN_SIGNALS: Final = frozenset({"bearish", "short", "sell", "negative"})
"""The two sides, spelled the ways `agents/conflict.py`'s ``_opposed`` already accepts them, so a
vote and a directional conflict can never disagree about which signals oppose."""

DEFAULT_AGREEMENT: Final = 2
"""The stated threshold: a direction is called when at least two analysts chose it.

Fixed on 2026-09-25, before `eval/decision_primitives.py` graded any threshold against a realised
move, as the smallest number of analysts that is agreement rather than one opinion. Panels here
hold two to four analysts, so 2-of-K is a majority on the small ones and a coalition on the large
ones. Every threshold is reported beside it (:func:`agreement_ladder`) so a reader who prefers
another can read that one instead of trusting this."""


def direction_of(signal: str) -> Direction | None:
    """The side a signal votes for, or ``None`` for neutral, insufficient evidence or unknown."""
    low = signal.strip().lower()
    if low in UP_SIGNALS:
        return "up"
    if low in DOWN_SIGNALS:
        return "down"
    return None


@dataclass(frozen=True, slots=True)
class AgreementVote:
    """What *m*-of-*K* agreement says about one panel at one threshold."""

    threshold: int
    """*m*: votes a direction needs before it is called."""

    voters: int
    """*K*: every analyst that returned a view, directional or not."""

    up: int
    down: int

    @property
    def abstaining(self) -> int:
        """Neutral and insufficient-evidence votes. They count in *K* and for neither side."""
        return self.voters - self.up - self.down

    @property
    def split(self) -> bool:
        """Both directions reached the threshold. Possible only when *m* is at most half of *K*."""
        return self.up >= self.threshold and self.down >= self.threshold

    @property
    def call(self) -> Direction | None:
        """The direction at least *m* analysts agree on, unless the other side also got there."""
        if self.split:
            return None
        if self.up >= self.threshold:
            return "up"
        if self.down >= self.threshold:
            return "down"
        return None

    @property
    def decisive(self) -> bool:
        return self.call is not None

    def as_dict(self) -> dict[str, object]:
        return {
            "threshold": self.threshold,
            "voters": self.voters,
            "up": self.up,
            "down": self.down,
            "abstaining": self.abstaining,
            "split": self.split,
            "call": self.call,
        }

    def render(self) -> str:
        outcome = "split" if self.split else self.call if self.call is not None else "no call"
        return f"{self.threshold}-of-{self.voters}: {outcome}"


def m_of_k(signals: Sequence[str], threshold: int = DEFAULT_AGREEMENT) -> AgreementVote:
    """GoEmotions' ``CheckAgreement`` over directions (see the module docstring for the change).

    ``signals`` are the analysts' own labels, one per view. A threshold below one would call a
    direction nobody chose, so it is refused rather than clamped.
    """
    if threshold < 1:
        raise ValueError("an agreement threshold below 1 calls a direction nobody chose")
    sides = [direction_of(s) for s in signals]
    return AgreementVote(
        threshold=threshold,
        voters=len(sides),
        up=sum(1 for s in sides if s == "up"),
        down=sum(1 for s in sides if s == "down"),
    )


def agreement_ladder(signals: Sequence[str]) -> tuple[AgreementVote, ...]:
    """The vote at every threshold from 1 to *K*, side by side — GoEmotions' 1+/2+/3+ report
    (``analyze_data.py:222-243``), so decisiveness can be read against consensus strength."""
    return tuple(m_of_k(signals, m) for m in range(1, len(signals) + 1))


def backs(intent: Intent, vote: AgreementVote) -> bool | None:
    """Whether the panel's *m*-of-*K* call is on the side the intent acts on.

    ``None`` when the intent opens no exposure — an abstention has no side to back — and a
    no-call or a split is ``False``: the intent acts where the panel did not agree to.
    """
    if not intent.verdict.opens_exposure:
        return None
    wanted: Direction = "up" if intent.side is Side.BUY else "down"
    return vote.call == wanted


def agreement_note(signals: Sequence[str], *, threshold: int = DEFAULT_AGREEMENT) -> str:
    """One line for the decision record: the tally, and the call at every threshold.

    The stated threshold is marked, so the line reads as a policy with its alternatives shown
    rather than as one number. It contains none of the phrases `paper/runner.py` flags on.
    """
    ladder = agreement_ladder(signals)
    if not ladder:
        return "[agreement] no analyst returned a view; no direction can be called"
    first = ladder[0]
    rungs = "; ".join(vote.render() + (" (stated threshold)" if vote.threshold == threshold else "") for vote in ladder)
    return (
        f"[agreement] {first.voters} analyst(s): {first.up} up, {first.down} down, {first.abstaining} neither — {rungs}"
    )


def _replace_quantity(intent: Intent, quantity: Decimal, *, required_hedge: tuple[str, ...] = ()) -> Intent:
    return Intent(
        symbol=intent.symbol,
        side=intent.side,  # never flipped
        quantity=quantity,
        verdict=intent.verdict,
        stated_confidence=intent.stated_confidence,
        thesis=intent.thesis,
        invalidation=intent.invalidation,
        required_hedge=required_hedge or intent.required_hedge,
    )


def _replace_verdict(intent: Intent, verdict: Verdict, *, quantity: Decimal | None = None) -> Intent:
    qty = intent.quantity if quantity is None else quantity
    return Intent(
        symbol=intent.symbol,
        side=intent.side,  # never flipped
        quantity=qty,
        verdict=verdict,
        stated_confidence=intent.stated_confidence,
        thesis=intent.thesis,
        # Invalidation conditions survive a downgrade: they are why the trade was refused or
        # delayed, and dropping them loses the reason on the way to the ledger.
        invalidation=intent.invalidation,
        required_hedge=intent.required_hedge,
    )


class PositionSide(StrEnum):
    """One venue position record's side. Bitget hedge mode holds both per symbol at once."""

    LONG = "long"
    SHORT = "short"
