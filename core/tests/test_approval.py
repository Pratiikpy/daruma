"""The approval minter: it re-derives the vault trade, never below the vault's floor or above the quote, binds the
execution hash the decision commits to, and mints ids the gateway recomputes (``tests/vectors/approvals.json``)."""

from __future__ import annotations

import dataclasses
import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from daruma_core.chain.pricing import trade_floor
from daruma_core.chain.vault import Trade, execution_hash
from daruma_core.costs import MAX_FEE_CEILING_WEI
from daruma_core.kernel.approval import (
    ApprovalError,
    Signer,
    approval_body,
    approval_id,
    approve,
    approve_swap,
    derive_trade,
)
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import Facts, Policy, Proposal, Ruling, Simulation, SimulationStage
from kbuild import NOW, USD, VAULT, facts, holding, proposal, vault

KEY = bytes(range(32))
SIGNER = Signer(177, VAULT, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")
OTHER_CHAIN = Signer(133, SIGNER.vault, SIGNER.agent)
SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "approval_vectors.py"


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("approval_vectors", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["approval_vectors"] = module
    spec.loader.exec_module(module)
    return module


def test_the_shared_vector_file_is_what_the_minter_computes() -> None:
    script = _script()
    out: Path = script.OUT
    assert out.read_text(encoding="utf-8") == script.render(), "run scripts/approval_vectors.py"


def test_a_trade_is_derived_from_the_ruling_alone_and_clears_the_vaults_floor() -> None:
    p = proposal()
    f = facts(p)
    plan = derive_trade(rule(p, f), f)
    assert plan.amount_in == p.amount_in and plan.buy
    m = f.vault.mandate
    assert f.pool.twap_tick is not None and f.quote is not None
    floor = trade_floor(asset_is_token0=True, fee=3_000, buy=True, amount_in=p.amount_in, agent_min_out=0,
                        twap_tick=f.pool.twap_tick, max_slippage_bps=m.max_slippage_bps, ref_fresh=True,
                        ref_tick=f.pool.ref_tick, max_ref_dev_bps=m.max_ref_dev_bps)  # fmt: skip
    assert floor <= plan.min_out <= f.quote.amount_out
    # the policy's deadline: the vault judges its 120 s limit at the swap, so the swap's window opens 120 s before it
    assert plan.deadline == NOW + Policy().deadline_s
    t = Trade(plan.pool, True, plan.amount_in, plan.min_out, plan.deadline, 0)
    assert plan.execution_hash == "0x" + execution_hash(177, VAULT, m.version, t).hex()


def test_a_narrowed_ruling_is_minted_at_the_narrowed_amount() -> None:
    p = proposal(amount_in=30 * USD)
    f = facts(p)
    r = rule(p, f)
    assert r.approved_amount_in < p.amount_in
    plan = derive_trade(r, f)
    assert plan.amount_in == r.approved_amount_in


def test_nothing_is_minted_for_a_refusal_or_a_tampered_ruling() -> None:
    p = proposal()
    f = facts(p)
    refused = rule(p, dataclasses.replace(f, engine_halted="CONFLICT"))
    with pytest.raises(ApprovalError):
        derive_trade(refused, f)
    good = rule(p, f)
    with pytest.raises(ApprovalError):
        derive_trade(dataclasses.replace(good, binding_reason="edited"), f)
    with pytest.raises(ApprovalError):
        derive_trade(good, dataclasses.replace(f, quote=None))


def test_a_vault_floor_above_the_quote_is_refused_before_anything_is_committed() -> None:
    p = proposal()
    f = facts(p)
    r = rule(p, f)
    assert f.quote is not None
    poor = dataclasses.replace(f, quote=dataclasses.replace(f.quote, amount_out=f.quote.amount_out // 2))
    with pytest.raises(ApprovalError, match="would revert"):
        derive_trade(r, poor)


def _at_swap(p: Proposal, f: Facts) -> tuple[Ruling, Facts]:
    """The second ruling, at the swap's block, with the vault's own checkTrade passing."""
    g = dataclasses.replace(f, simulation=Simulation(True, None, 0, SimulationStage.VAULT))
    return rule(p, g), g


def test_the_swap_approval_binds_the_committed_plan_and_its_decision() -> None:
    p = proposal(buy=False, amount_in=50 * 10**18)
    f = facts(p, vault=vault(**holding()))
    plan = derive_trade(rule(p, f), f)
    again, g = _at_swap(p, f)
    a = approve_swap(plan, 9, again, g, KEY)
    assert a.terms["trade"]["decisionId"] == 9 and a.terms["trade"]["amountIn"] == plan.amount_in
    assert a.approval_id == approval_id(KEY, SIGNER, a.terms, a.fee_ceiling_wei, a.deadline_unix)
    req = a.request()
    assert req["terms"]["trade"]["amountIn"] == str(plan.amount_in) and req["feeCeilingWei"] == str(a.fee_ceiling_wei)
    with pytest.raises(ApprovalError, match="no longer hashes"):
        approve_swap(dataclasses.replace(plan, min_out=plan.min_out - 1), 9, again, g, KEY)


def test_the_swap_needs_the_vaults_own_simulation_and_a_ruling_on_the_same_facts() -> None:
    p = proposal()
    f = facts(p)
    plan = derive_trade(rule(p, f), f)
    with pytest.raises(ApprovalError, match="checkTrade"):
        approve_swap(plan, 1, rule(p, f), f, KEY)
    again, g = _at_swap(p, f)
    with pytest.raises(ApprovalError, match="other facts"):
        approve_swap(plan, 1, again, dataclasses.replace(g, block_number=g.block_number + 1), KEY)
    refused = dataclasses.replace(g, simulation=Simulation(False, "Cooldown(1)", 0, SimulationStage.VAULT))
    with pytest.raises(ApprovalError):
        approve_swap(plan, 1, rule(p, refused), refused, KEY)
    # between commit and swap a limit moved: the kernel now allows less, so nothing is approved
    tighter = dataclasses.replace(g, vault=dataclasses.replace(g.vault, day_notional=95 * USD))
    with pytest.raises(ApprovalError, match="allows only"):
        approve_swap(plan, 1, rule(p, tighter), tighter, KEY)
    assert approve_swap(plan, 1, again, g, KEY).terms["trade"]["decisionId"] == 1


def test_an_approval_is_bound_to_its_chain_terms_fee_ceiling_deadline_and_key() -> None:
    terms = {"kind": "heartbeat"}
    base = approval_id(KEY, SIGNER, terms, 10**17, 1_900_000_000)
    assert approval_id(KEY, OTHER_CHAIN, terms, 10**17, 1_900_000_000) != base
    assert approval_id(KEY, SIGNER, {"kind": "settle", "id": 1}, 10**17, 1_900_000_000) != base
    assert approval_id(KEY, SIGNER, terms, 10**17 + 1, 1_900_000_000) != base
    assert approval_id(KEY, SIGNER, terms, 10**17, 1_900_000_001) != base
    assert approval_id(bytes(32), SIGNER, terms, 10**17, 1_900_000_000) != base
    with pytest.raises(ApprovalError):
        approval_id(b"short", SIGNER, terms, 10**17, 1)


def test_an_approval_names_its_vault_and_agent() -> None:
    terms = {"kind": "heartbeat"}
    base = approval_id(KEY, SIGNER, terms, 10**17, 1)
    assert approval_id(KEY, Signer(177, "0x" + "11" * 20, SIGNER.agent), terms, 10**17, 1) != base
    assert approval_id(KEY, Signer(177, SIGNER.vault, "0x" + "22" * 20), terms, 10**17, 1) != base
    assert approval_id(KEY, Signer(177, SIGNER.vault.lower(), SIGNER.agent.upper().replace("0X", "0x")), terms,
                       10**17, 1) == base  # fmt: skip


def test_free_text_is_kept_exactly_and_only_named_fields_are_hex() -> None:
    reveal = {"kind": "reveal", "id": 1, "salt": "0x" + "AB" * 32, "text": "0xAB\n", "note": {}}
    body = approval_body(SIGNER, reveal, 1, 2)
    assert b'"text":"0xAB\\n"' in body, "a text that looks like hex is not lowercased"
    assert b"ab" * 32 in body, "the salt is"
    with pytest.raises(ApprovalError):
        approval_body(SIGNER, {**reveal, "text": "lone \ud800 surrogate"}, 1, 2)
    with pytest.raises(ApprovalError):
        approval_body(SIGNER, {**reveal, "salt": "0xAB\n"}, 1, 2)


def test_the_body_is_canonical_whatever_the_key_order_or_hex_case() -> None:
    one = {"kind": "commit", "commitHash": "0x" + "AB" * 32, "executionHash": "0x" + "cd" * 32}
    two = {"executionHash": "0x" + "CD" * 32, "kind": "commit", "commitHash": "0x" + "ab" * 32}
    assert approval_body(SIGNER, one, 1, 2) == approval_body(SIGNER, two, 1, 2)
    text = {"kind": "reveal", "id": 1, "salt": "0x" + "00" * 32, "text": "0xABcd Text", "note": {}}
    assert b"0xABcd Text" in approval_body(SIGNER, text, 1, 2)


def test_only_the_agents_calls_with_a_bounded_fee_can_be_approved() -> None:
    with pytest.raises(ApprovalError):
        approve({"kind": "withdraw"}, SIGNER, 10**17, 1, KEY, "")
    with pytest.raises(ApprovalError):
        approve({"kind": "cancel"}, SIGNER, 10**17, 1, KEY, "")
    with pytest.raises(ApprovalError):
        approve({"kind": "heartbeat"}, SIGNER, MAX_FEE_CEILING_WEI + 1, 1, KEY, "")
    with pytest.raises(ApprovalError):
        approve({"kind": "heartbeat"}, SIGNER, 0, 1, KEY, "")
