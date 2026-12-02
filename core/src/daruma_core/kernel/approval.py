"""The approval minter: the last step, and the only code that makes an approval the gateway will sign.

The pattern is t2-sentiment-agent's ``kernel/approval.py``: it trusts nothing it is handed. It re-verifies the ruling's
hash, re-derives the vault trade from the ruling and the facts alone, and binds every field the vault will check. The
approval id is an HMAC-SHA256, under a key only the kernel and the gateway hold, over the canonical body the gateway
recomputes before it accepts an intent (``gateway/src/engine/engine.ts``, ``approvalBody``): an approval for other
terms, another chain, vault or agent, another fee ceiling or another deadline does not verify, and nothing else can
mint one.

Canonical body: ``{"chainId", "vault", "agent", "terms", "feeCeilingWei", "deadlineUnix"}`` as canonical JSON (sorted
keys, no whitespace, every integer a decimal string), with the address and hash fields (``HEX_FIELDS``) in lower case
and every other string, free text above all, exactly as given.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from dataclasses import dataclass
from typing import Any

from daruma_core.chain.pricing import BPS, mul_div, trade_floor
from daruma_core.chain.vault import Trade, execution_hash
from daruma_core.costs import MAX_FEE_CEILING_WEI
from daruma_core.costs import fee_ceiling_wei as ceiling_for
from daruma_core.hashing import canonical_json
from daruma_core.kernel.arb import ArbFacts, ArbRuling, arb_facts_hash, arb_terms, rule_arb
from daruma_core.kernel.kernel import facts_hash
from daruma_core.kernel.types import Facts, KernelError, Ruling, SimulationStage

HEX_FIELDS = frozenset(
    {
        "vault",
        "agent",
        "pool",
        "asset",
        "buyFactory",
        "sellFactory",
        "commitHash",
        "executionHash",
        "salt",
        "reason",
        "root",
        "signature",
    }
)
"""The fields holding addresses or hashes, written in lower case (``gateway/src/engine/engine.ts`` ``HEX_FIELDS``)."""
_HEX = re.compile(r"0x[0-9a-fA-F]*")
APPROVAL_KEY_BYTES = 32
KINDS = frozenset(
    {
        "commit",
        "reveal",
        "settle",
        "arb",
        "swap",
        "ruleFill",
        "heartbeat",
        "pauseEntries",
        "tighten",
        "stopOut",
        "checkpoint",
        "anchor",
        "refUpdate",
        "settleUnrevealed",
    }
)


MAX_COMMIT_AGE_S = 590
"""Inside ``DecisionBook.MAX_COMMIT_AGE_BLOCKS`` (300 blocks, 600 s at two-second blocks): an older commitment is
refused."""


class ApprovalError(KernelError):
    """The minter refused: what it was handed does not re-derive to an approvable trade."""


def _wire(value: Any, key: str = "") -> Any:
    if isinstance(value, str):
        if key in HEX_FIELDS:
            if _HEX.fullmatch(value) is None:
                raise ApprovalError(f"{key} must be 0x and hex, not {value!r}")
            return value.lower()
        return value
    if isinstance(value, dict):
        return {k: _wire(v, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_wire(v) for v in value]
    return value


@dataclass(frozen=True)
class Signer:
    """Whose call an approval is for: the chain, the vault and the agent key. All three are inside the body."""

    chain_id: int
    vault: str
    agent: str


def approval_body(s: Signer, terms: dict[str, Any], fee_ceiling_wei: int, deadline_unix: int) -> bytes:
    """The bytes an approval id signs. The gateway computes the same bytes from the intent it is sent."""
    body = {
        "chainId": s.chain_id,
        "vault": s.vault,
        "agent": s.agent,
        "terms": terms,
        "feeCeilingWei": fee_ceiling_wei,
        "deadlineUnix": deadline_unix,
    }
    try:
        return canonical_json(_wire(body))
    except UnicodeEncodeError as error:
        raise ApprovalError("a lone surrogate has no canonical form") from error


def approval_id(key: bytes, s: Signer, terms: dict[str, Any], fee_ceiling_wei: int, deadline_unix: int) -> str:
    if len(key) != APPROVAL_KEY_BYTES:
        raise ApprovalError("the approval key is 32 bytes")
    body = approval_body(s, terms, fee_ceiling_wei, deadline_unix)
    return "0x" + hmac.new(key, body, hashlib.sha256).hexdigest()


# the fields the gateway's schema takes as decimal strings (uint64 and wider); the narrower ones are JSON numbers
_STRING_INTS = frozenset(
    {"id", "amountIn", "minOut", "deadline", "decisionId", "version", "expiry", "maxTradeQuote", "dailyNotionalQuote",
     "dailyCostQuote", "maxSliceIn", "fromRecord", "toRecord", "minProfit", "total", "maxPerFill", "salt"}
)  # fmt: skip


def _request_form(v: Any, key: str = "") -> Any:
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, int):
        return str(v) if key in _STRING_INTS else v
    if isinstance(v, dict):
        return {k: _request_form(x, k) for k, x in v.items()}
    return v


@dataclass(frozen=True)
class Approval:
    """What the gateway's ``POST /v1/intents`` takes, with the ruling it came from."""

    approval_id: str
    signer: Signer
    terms: dict[str, Any]
    fee_ceiling_wei: int
    deadline_unix: int
    ruling_id: str

    def request(self) -> dict[str, Any]:
        """The intent request body, amounts as decimal strings as the gateway's schema takes them."""
        return {
            "approvalId": self.approval_id,
            "terms": _request_form(self.terms),
            "feeCeilingWei": str(self.fee_ceiling_wei),
            "deadlineUnix": self.deadline_unix,
        }


@dataclass(frozen=True)
class TradePlan:
    """The vault trade a ruling allows, before its decision is committed: the decision commits to its hash."""

    pool: str
    buy: bool
    amount_in: int
    min_out: int
    deadline: int
    execution_hash: str
    ruling_id: str


def derive_trade(r: Ruling, f: Facts) -> TradePlan:
    """Re-derive the trade from the ruling and the facts: the amount it approved, a floor at or above the vault's
    strictest one, and a deadline the vault accepts."""
    try:
        r.verify()
    except KernelError as error:
        raise ApprovalError(f"the ruling does not verify: {error}") from error
    if not r.approved:
        raise ApprovalError(f"the ruling approves nothing: {r.binding_reason}")
    p = r.proposal
    if p.pool.lower() != f.pool.config.pool.lower():
        raise ApprovalError("the ruling is for another pool than the facts")
    if f.quote is None or f.pool.twap_tick is None:
        raise ApprovalError("no quote or no TWAP to set the floor from")
    m = f.vault.mandate
    amount = r.approved_amount_in
    # a narrowed trade moves the price less, so the proportional share of the quote is a floor it will clear
    quoted = mul_div(f.quote.amount_out, amount, p.amount_in)
    agent_floor = mul_div(quoted, BPS - m.max_slippage_bps, BPS)
    vault_floor = trade_floor(
        asset_is_token0=f.pool.config.asset_is_token0,
        fee=f.pool.config.fee,
        buy=p.buy,
        amount_in=amount,
        agent_min_out=0,
        twap_tick=f.pool.twap_tick,
        max_slippage_bps=m.max_slippage_bps,
        ref_fresh=f.pool.ref_fresh,
        ref_tick=f.pool.ref_tick,
        max_ref_dev_bps=m.max_ref_dev_bps,
    )
    min_out = max(agent_floor, vault_floor)
    if min_out > quoted:
        raise ApprovalError(f"the vault's floor {min_out} is above the quote {quoted}: the swap would revert")
    # fixed now, at the commitment, and judged by the vault at the swap: it may be up to 120 s ahead of that block, so a
    # deadline past 120 s from now opens the swap's window later rather than closing it sooner
    if not 0 < f.policy.deadline_s <= MAX_COMMIT_AGE_S:
        raise ApprovalError(f"a trade's deadline is 1 to {MAX_COMMIT_AGE_S} s after its commitment")
    deadline = f.now + f.policy.deadline_s
    trade = Trade(f.pool.config.pool, p.buy, amount, min_out, deadline, 0)
    h = execution_hash(f.vault.chain_id, f.vault.vault, m.version, trade)
    return TradePlan(trade.pool, trade.buy, amount, min_out, deadline, "0x" + h.hex(), r.ruling_id)


def approve_swap(plan: TradePlan, decision_id: int, ruling: Ruling, f: Facts, key: bytes) -> Approval:
    """The swap's approval, once its decision is revealed and its id known. ``ruling`` is a second ruling on the same
    trade at the swap's block, whose simulation is the vault's own ``checkTrade``: the swap is approved only if every
    gate still allows all of it. The execution hash is recomputed, so a plan altered after its decision committed to
    it is refused here rather than by the vault."""
    trade = Trade(plan.pool, plan.buy, plan.amount_in, plan.min_out, plan.deadline, decision_id)
    again = "0x" + execution_hash(f.vault.chain_id, f.vault.vault, f.vault.mandate.version, trade).hex()
    if again != plan.execution_hash:
        raise ApprovalError("the plan no longer hashes to what its decision committed to")
    try:
        ruling.verify()
    except KernelError as error:
        raise ApprovalError(f"the swap's ruling does not verify: {error}") from error
    if ruling.facts_hash != facts_hash(f):
        raise ApprovalError("the swap's ruling was made on other facts")
    if f.simulation is None or f.simulation.stage is not SimulationStage.VAULT or not f.simulation.passed:
        raise ApprovalError("the swap needs the vault's own checkTrade to pass at its block")
    p = ruling.proposal
    if p.buy != plan.buy or p.pool.lower() != plan.pool.lower() or p.amount_in != plan.amount_in:
        raise ApprovalError("the swap's ruling is for another trade than the plan")
    if ruling.approved_amount_in != plan.amount_in:
        allowed = ruling.approved_amount_in
        raise ApprovalError(f"at the swap's block the kernel allows only {allowed}: {ruling.binding_reason}")
    terms = {
        "kind": "swap",
        "trade": {
            "pool": plan.pool,
            "buy": plan.buy,
            "amountIn": plan.amount_in,
            "minOut": plan.min_out,
            "deadline": plan.deadline,
            "decisionId": decision_id,
        },
    }
    if f.quote is None:
        raise ApprovalError("the swap's facts hold no quote, so no gas price to size its fee ceiling from")
    ceiling = min(ceiling_for("swap", f.quote.gas_price_wei), f.policy.fee_ceiling_wei)
    return approve(terms, signer_of(f), ceiling, plan.deadline, key, ruling.ruling_id)


def approve_arb(ruling: ArbRuling, facts: ArbFacts, deadline: int, key: bytes) -> Approval:
    """An arbitrage's approval, only for a ruling that approved it on exactly these facts: the terms and the fee
    ceiling are derived here from the facts and the ruling, never taken from the caller (review M4)."""
    if ruling.facts_hash != arb_facts_hash(facts):
        raise ApprovalError("the arbitrage's ruling was made on other facts")
    if not ruling.approved:
        raise ApprovalError(f"the kernel refused the arbitrage: {ruling.binding}")
    if rule_arb(facts, ruling.policy).ruling_id != ruling.ruling_id:
        raise ApprovalError("the arbitrage's ruling does not reproduce from its facts")
    if not facts.block_time < deadline <= facts.block_time + MAX_ARB_DEADLINE_S:
        raise ApprovalError(f"an arbitrage's deadline is within {MAX_ARB_DEADLINE_S} s of its block")
    signer = Signer(chain_id=facts.chain_id, vault=facts.vault, agent=facts.agent)
    return approve(arb_terms(facts, deadline), signer, ruling.fee_ceiling_wei, deadline, key, ruling.ruling_id)


MAX_ARB_DEADLINE_S = 120


def signer_of(f: Facts) -> Signer:
    return Signer(chain_id=f.vault.chain_id, vault=f.vault.vault, agent=f.vault.agent)


def approve(
    terms: dict[str, Any], signer: Signer, fee_ceiling_wei: int, deadline_unix: int, key: bytes, ruling_id: str
) -> Approval:
    """An approval for any call the agent key makes (commit, reveal, heartbeat, a swap from ``approve_swap``)."""
    kind = terms.get("kind")
    if kind not in KINDS:
        raise ApprovalError(f"no approval exists for a call of kind {kind!r}")
    if not 0 < fee_ceiling_wei <= MAX_FEE_CEILING_WEI:
        raise ApprovalError("the fee ceiling is from 1 wei to 1 HSK")
    return Approval(
        approval_id=approval_id(key, signer, terms, fee_ceiling_wei, deadline_unix),
        signer=signer,
        terms=terms,
        fee_ceiling_wei=fee_ceiling_wei,
        deadline_unix=deadline_unix,
        ruling_id=ruling_id,
    )
