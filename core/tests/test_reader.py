"""The facts read from the chain, and the kernel against the real vault on a fork of HSK Chain mainnet.

A buy the kernel approves is committed, revealed, passes the vault's own ``checkTrade``, is minted, and executes; a
buy the kernel refuses for a rule it mirrors (the cooldown, the calibration-tiered size cap) is refused by the vault
with that rule's own error. The view signatures the reader uses are checked against the compiled ABI first."""

from __future__ import annotations

import json
from collections.abc import Iterator
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from eth_abi.abi import decode
from eth_hash.auto import keccak

from daruma_core.chain.pricing import value_at_tick
from daruma_core.chain.quote import quote_exact_input
from daruma_core.chain.reader import POOL_VIEWS, VIEWS, mean_tick, read_pool, read_vault, simulate
from daruma_core.chain.vault import Trade, execution_hash, mandate_hash
from daruma_core.kernel.approval import approve_swap, derive_trade
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import Facts, Leash, Proposal, QuoteFacts, Simulation, SimulationStage
from daruma_core.risk.circuit import Activation
from fork import ACCOUNTS, POOL, USDT, WHSK, Fork, calldata, start

OUT = Path(__file__).resolve().parents[2] / "contracts" / "out"
KEY = bytes(range(32))
USD = 10**6
NOTE = "(address,bool,int24,uint16,uint32,bool)"


def _abi_type(x: dict[str, Any]) -> str:
    if x["type"].startswith("tuple"):
        return "(" + ",".join(_abi_type(c) for c in x["components"]) + ")" + str(x["type"])[5:]
    return str(x["type"])


def test_every_view_the_reader_calls_is_in_the_compiled_contracts() -> None:
    for key, (contract, name, args, outs) in VIEWS.items():
        abi = json.loads((OUT / f"{contract}.sol" / f"{contract}.json").read_text(encoding="utf-8"))["abi"]
        found = [x for x in abi if x.get("type") == "function" and x["name"] == name]
        assert found, f"{contract}.{name} is not in the build"
        shapes = {(tuple(_abi_type(i) for i in x["inputs"]), tuple(_abi_type(o) for o in x["outputs"])) for x in found}
        assert (args, outs) in shapes, f"{key}: {contract}.{name} is {shapes}"
    assert set(POOL_VIEWS) == {"slot0", "liquidity", "observe", "balanceOf"}


@pytest.fixture(scope="module")
def fork() -> Iterator[Fork]:
    f = start(18_610)
    try:
        yield f
    finally:
        f.stop()


def _facts(f: Fork, p: Proposal, stage: SimulationStage, trade: Trade | None = None) -> Facts:
    number, now = f.head()
    block = f.rpc.request("eth_getBlockByNumber", [hex(number), False])
    # every read pinned to this block by its hash (EIP-1898), as the agent reads: one instant even across a reorg
    at: str = block["hash"]
    vf, cfg, _book, reference = read_vault(f.rpc, f.vault, POOL, 177, at)
    pool = read_pool(f.rpc, f.vault, cfg, reference, vf.mandate.twap_window, now, certified=True, block=at)
    token_in, token_out = (USDT, WHSK) if p.buy else (WHSK, USDT)
    q = quote_exact_input(f.rpc, 177, token_in, token_out, cfg.fee, p.amount_in, pool.spot_sqrt, at)
    gas_price = int(f.rpc.request("eth_gasPrice", []), 16)
    gas_wei = 3 * max(q.gas_estimate, 200_000) * gas_price
    if stage is SimulationStage.VAULT:
        assert trade is not None
        sim = simulate(f.rpc, f.vault, ACCOUNTS["agent"], trade, at)
    else:
        sim = Simulation(q.ok, q.revert, 0, SimulationStage.QUOTE)
    gas_quote = value_at_tick(True, pool.twap_tick or pool.spot_tick, gas_wei)
    return Facts(
        block_number=number,
        block_hash=block["hash"],
        now=now,
        snapshot_age_s=0,
        vault=vf,
        pool=pool,
        quote=QuoteFacts(q.amount_out, q.impact_bps, q.sqrt_price_after, 0, q.gas_estimate, gas_price, gas_quote),
        simulation=sim,
        breaker=Activation.ACTIVE,
        drawdown=Decimal(0),
        engine_halted=None,
        protections=(),
        consecutive_rejections=0,
        leash=Leash(baseline_asset_bps=3_000, tilt_bps=1_000, downtrend=False),
        predictions=(),
        payoff=Decimal("1.5"),
        owner_approved=None,
    )


def _decide(f: Fork, trade: Trade, label: bytes, pool: str = POOL) -> int:
    """Commit a decision to ``trade`` and reveal it, as the agent: what the engine does with the minted approvals."""
    number, _ = f.head()
    vf, *_ = read_vault(f.rpc, f.vault, POOL, 177, number)
    level = mean_tick(f.rpc, pool, 300, number)
    assert level is not None
    # the book measures the price over the 300 seconds ending at the commit block, which drifts by a few ticks after
    # a buy: a level in the middle of the allowed 10 to 50 ticks above it stays inside the band
    note = (pool, True, level + 30, 6_000, 3_600, True)
    salt = keccak(label)
    text = "the kernel fork test decision"
    (commit_hash,) = decode(
        ["bytes32"],
        f.rpc.call(
            f.book, bytes.fromhex(calldata("commitmentOf", (NOTE, "bytes32", "string"), (note, salt, text))[2:]), number
        ),
    )
    (decision_id,) = decode(["uint256"], f.rpc.call(f.book, bytes.fromhex(calldata("count", (), ())[2:]), number))
    h = execution_hash(177, f.vault, vf.mandate.version, trade)
    f.send("agent", f.book, calldata("commit", ("bytes32", "bytes32"), (commit_hash, h)))
    f.rpc.request("evm_mine", [])
    f.send("agent", f.book, calldata("reveal", ("uint256", NOTE, "bytes32", "string"), (decision_id, note, salt, text)))
    return int(decision_id)


def _selector(signature: str) -> str:
    return "0x" + keccak(signature.encode()).hex()[:8]


@pytest.mark.fork
def test_the_vault_read_from_chain_is_the_deployed_mandate_and_hash(fork: Fork) -> None:
    number, _ = fork.head()
    vf, cfg, _, _ = read_vault(fork.rpc, fork.vault, POOL, 177, number)
    assert "0x" + mandate_hash(vf.mandate).hex() == vf.mandate_hash_on_chain
    assert vf.mandate.max_trade_quote == 20 * USD and vf.mandate.twap_window == 450
    assert vf.nav == 200 * USD and vf.quote_balance == 200 * USD
    assert vf.agent.lower() == ACCOUNTS["agent"].lower()
    assert cfg.asset.lower() == WHSK.lower() and cfg.enabled and cfg.asset_is_token0
    assert vf.size_tier_bps == 5_000, "the book's cold-start tier, read from the book the vault is linked to"


@pytest.mark.fork
def test_a_buy_the_kernel_approves_passes_the_vault_and_executes(fork: Fork) -> None:
    p = Proposal(POOL, True, 3 * USD, 6_000, 150, False, "fork test")
    f = _facts(fork, p, SimulationStage.QUOTE)
    r = rule(p, f)
    assert r.approved_amount_in == 3 * USD, r.binding_reason
    plan = derive_trade(r, f)
    trade = Trade(plan.pool, plan.buy, plan.amount_in, plan.min_out, plan.deadline, 0)
    decision_id = _decide(fork, trade, b"approve")
    trade = Trade(plan.pool, plan.buy, plan.amount_in, plan.min_out, plan.deadline, decision_id)
    g = _facts(fork, p, SimulationStage.VAULT, trade)
    assert g.simulation is not None and g.simulation.passed, g.simulation
    assert g.simulation.vault_min_out <= plan.min_out
    second = rule(p, g)
    approval = approve_swap(plan, decision_id, second, g, KEY)
    t = approval.terms["trade"]
    fork.send(
        "agent",
        fork.vault,
        calldata(
            "swap",
            ("(address,bool,uint256,uint256,uint64,uint256)",),
            ((t["pool"], t["buy"], t["amountIn"], t["minOut"], t["deadline"], t["decisionId"]),),
        ),
    )
    number, _ = fork.head()
    vf, *_ = read_vault(fork.rpc, fork.vault, POOL, 177, number)
    assert vf.quote_balance == 197 * USD, "exactly the approved amount left the vault"
    assert vf.position.qty >= plan.min_out, "at least the minted floor arrived"
    assert vf.day_trades == 1


@pytest.mark.fork
def test_the_cooldown_is_refused_by_the_kernel_and_by_the_vault(fork: Fork) -> None:
    p = Proposal(POOL, True, 3 * USD, 6_000, 150, False, "inside the cooldown")
    f = _facts(fork, p, SimulationStage.QUOTE)
    r = rule(p, f)
    assert r.approved_amount_in == 0 and r.binding_gate == 8, r.binding_reason
    _, now = fork.head()
    trade = Trade(POOL, True, 3 * USD, 1, now + 100, 0)
    decision_id = _decide(fork, trade, b"cooldown")
    trade = Trade(POOL, True, 3 * USD, 1, now + 100, decision_id)
    number, _ = fork.head()
    sim = simulate(fork.rpc, fork.vault, ACCOUNTS["agent"], trade, number)
    assert not sim.passed and sim.revert is not None
    assert sim.revert.startswith(_selector("Cooldown(uint64)")), sim.revert


@pytest.mark.fork
def test_the_tiered_size_cap_is_the_kernels_and_the_vaults(fork: Fork) -> None:
    fork.warp(660)  # past the cooldown
    fork.refresh_reference()
    p = Proposal(POOL, True, 25 * USD, 6_000, 150, False, "above the tiered cap")
    f = _facts(fork, p, SimulationStage.QUOTE)
    r = rule(p, f)
    size_gate = next(v for v in r.verdicts if v.gate == 6)
    assert size_gate.ceiling == 10 * USD, size_gate.reason
    # sizing's 5% of a vault just under 200 USDT after the first trade's costs binds a little lower still
    assert 0 < r.approved_amount_in <= 10 * USD and r.binding_gate in {6, 11}, r.binding_reason
    _, now = fork.head()
    trade = Trade(POOL, True, 25 * USD, 1, now + 100, 0)
    decision_id = _decide(fork, trade, b"oversize")
    trade = Trade(POOL, True, 25 * USD, 1, now + 100, decision_id)
    number, _ = fork.head()
    sim = simulate(fork.rpc, fork.vault, ACCOUNTS["agent"], trade, number)
    assert not sim.passed and sim.revert is not None
    assert sim.revert.startswith(_selector("TradeTooLarge(uint256,uint256)")), sim.revert
    # the vault names the binding number: the same cap the kernel found
    (_, cap) = decode(["uint256", "uint256"], bytes.fromhex(sim.revert[10:]))
    assert cap == 10 * USD


@pytest.mark.fork
def test_the_engines_gas_headroom_covers_every_transaction_sent(fork: Fork) -> None:
    assert fork.gas_ratios, "no transaction was sent"
    assert max(fork.gas_ratios) <= 1.25, f"gas used reached {max(fork.gas_ratios):.3f} of the estimate"


ROUTER = "0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3"
EXACT_INPUT_SINGLE = ("(address,address,uint24,address,uint256,uint256,uint160)",)


def _push(fork: Fork, usdt: int) -> None:
    """Someone buys WHSK with ``usdt`` through HSKSwap's router, so spot runs ahead of the TWAP."""
    fork.send("owner", USDT, calldata("approve", ("address", "uint256"), (ROUTER, usdt)))
    fork.send(
        "owner",
        ROUTER,
        calldata("exactInputSingle", EXACT_INPUT_SINGLE, ((USDT, WHSK, 3_000, ACCOUNTS["owner"], usdt, 1, 0),)),
    )


@pytest.mark.fork
@pytest.mark.parametrize("push_usdt", [60 * USD, 150 * USD])
def test_with_spot_pushed_off_the_twap_whatever_the_kernel_approves_executes(fork: Fork, push_usdt: int) -> None:
    """Review findings 1 to 3 end to end: the vault's post-buy limits and its TWAP-anchored price limit hold for every
    amount the kernel approves, with the pool's spot moved away from its TWAP by someone else's trade."""
    fork.warp(660)
    fork.refresh_reference()
    _push(fork, push_usdt)
    fork.refresh_reference()  # the world follows the pool here, so only the TWAP lags
    number, _ = fork.head()
    _, cfg, _, reference = read_vault(fork.rpc, fork.vault, POOL, 177, number)
    pool = read_pool(fork.rpc, fork.vault, cfg, reference, 450, 0, True, number)
    assert pool.twap_tick is not None
    assert pool.spot_tick > pool.twap_tick, "the push moved spot above the TWAP"
    assert pool.code_unchanged, "the router's and the asset's code are the ones listed"
    p = Proposal(POOL, True, 10 * USD, 6_000, 150, False, "after a push")
    f = _facts(fork, p, SimulationStage.QUOTE)
    r = rule(p, f)
    if not r.approved:
        pytest.skip(f"refused, which costs nothing: {r.binding_reason}")
    if r.approved_amount_in < p.amount_in:
        # the planner's loop: re-quote at the narrowed size and rule again; only a whole approval is minted
        p = Proposal(POOL, True, r.approved_amount_in, 6_000, 150, False, "narrowed")
        f = _facts(fork, p, SimulationStage.QUOTE)
        r = rule(p, f)
        assert r.approved_amount_in == p.amount_in, r.binding_reason
    plan = derive_trade(r, f)
    decision_id = _decide(fork, Trade(plan.pool, True, plan.amount_in, plan.min_out, plan.deadline, 0), b"pushed")
    trade = Trade(plan.pool, True, plan.amount_in, plan.min_out, plan.deadline, decision_id)
    g = _facts(fork, p, SimulationStage.VAULT, trade)
    approval = approve_swap(plan, decision_id, rule(p, g), g, KEY)
    before, _ = fork.head()
    vf, *_ = read_vault(fork.rpc, fork.vault, POOL, 177, before)
    t = approval.terms["trade"]
    fork.send(
        "agent",
        fork.vault,
        calldata(
            "swap",
            ("(address,bool,uint256,uint256,uint64,uint256)",),
            ((t["pool"], t["buy"], t["amountIn"], t["minOut"], t["deadline"], t["decisionId"]),),
        ),
    )
    after, _ = fork.head()
    va, *_ = read_vault(fork.rpc, fork.vault, POOL, 177, after)
    assert va.quote_balance == vf.quote_balance - plan.amount_in
    assert va.position.qty - vf.position.qty >= plan.min_out
