"""The keeper's duties against the real contracts on a fork of HSK Chain mainnet, each call sent as the keeper: the
reference moved toward the world within the feed's bounds, a decision settled in its window, the day rolled, and a
deliberately silent agent's position closed out by the keeper, a third address (PRD V11)."""

from __future__ import annotations

from collections.abc import Iterator

import pytest

from daruma_core.chain.pricing import StopReason
from daruma_core.chain.reader import STATUS, KeeperFacts, read_balances, read_keeper_facts, read_vault
from daruma_core.chain.vault import Trade
from daruma_core.keeper.duties import (
    Balance,
    KeeperState,
    Target,
    day_duty,
    reconcile_duty,
    reference_duty,
    settlement_duty,
    stop_duty,
)
from daruma_core.kernel.approval import Approval, approve_swap, derive_trade
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import Proposal, SimulationStage
from daruma_core.protect.protections import active, build
from daruma_core.protect.trades import closed_trades
from fork import ACCOUNTS, POOL, USDT, Fork, calldata, start
from test_reader import KEY, USD, _decide, _facts

DECISION = "(bytes32,bytes32,uint64,uint64,uint8,bool,bool,bool,bool,bool,(address,bool,int24,uint16,uint32,bool),int24,int24,int24,uint32)"  # noqa: E501


@pytest.fixture(scope="module")
def fork() -> Iterator[Fork]:
    f = start(18_612)
    try:
        yield f
    finally:
        f.stop()


def _send(fork: Fork, terms: dict[str, object]) -> None:
    """A keeper action as the call the keeper's engine would build (gateway/src/engine/calls.ts)."""
    kind = terms["kind"]
    if kind == "refUpdate":
        fork.send("keeper", fork.feed, calldata("update", ("address", "int24"), (terms["pool"], terms["tick"])))
    elif kind in {"settle", "settleUnrevealed"}:
        fork.send("keeper", fork.book, calldata(str(kind), ("uint256",), (terms["id"],)))
    elif kind == "checkpoint":
        fork.send("keeper", fork.vault, calldata("checkpoint", (), ()))
    elif kind == "reconcile":
        fork.send("keeper", fork.vault, calldata("reconcile", ("address",), (terms["token"],)))
    elif kind == "stopOut":
        fork.send("keeper", fork.vault,
                  calldata("stopOut", ("address", "uint256"), (terms["asset"], terms["maxSliceIn"])))  # fmt: skip
    else:
        raise AssertionError(f"the keeper never makes a {kind} call")


def _facts_now(fork: Fork) -> tuple[int, KeeperFacts]:
    head, now = fork.head()
    return now, read_keeper_facts(fork.rpc, fork.vault, head)


@pytest.mark.fork
def test_the_reference_moves_toward_the_world_inside_the_feeds_bounds(fork: Fork) -> None:
    now, facts = _facts_now(fork)
    start_tick = facts.pool(POOL).feed.tick
    world = start_tick + 700  # further than one step of 500
    acts, alerts = reference_duty(POOL, facts.pool(POOL).feed, Target(world, "ok", "test"), now)
    assert acts[0].terms["tick"] == start_tick + 500 and any("allows" in a.reason for a in alerts)
    _send(fork, acts[0].terms)
    now, facts = _facts_now(fork)
    assert facts.pool(POOL).feed.tick == start_tick + 500
    # the hourly budget of 2000 is not yet spent: the rest of the way in the next step
    acts, _ = reference_duty(POOL, facts.pool(POOL).feed, Target(world, "ok", "test"), now)
    _send(fork, acts[0].terms)
    now, facts = _facts_now(fork)
    assert facts.pool(POOL).feed.tick == world
    # back to the pool's own price for the trades below
    for _ in range(3):
        _, f2 = _facts_now(fork)
        acts, _ = reference_duty(POOL, f2.pool(POOL).feed, Target(f2.pool(POOL).spot_tick, "ok", "test"), now)
        if acts:
            _send(fork, acts[0].terms)


@pytest.mark.fork
def test_a_decision_is_settled_in_its_window_and_the_day_is_rolled(fork: Fork) -> None:
    now, _ = _facts_now(fork)
    trade = Trade(POOL, True, 1 * USD, 1, now + 100, 0)
    decision_id = _decide(fork, trade, b"settle-me")
    fork.warp(3_601)  # the note's horizon is an hour; nobody touches the feed meanwhile: a calm market
    now, facts = _facts_now(fork)
    acts, _ = settlement_duty(facts.open_decisions, now)
    mine = [a for a in acts if a.terms["id"] == decision_id]
    assert mine and mine[0].terms["kind"] == "settle"
    # the keeper writes the reference first in a pass with a settlement due, even for no move (review finding 2)
    ref, _ = reference_duty(
        POOL, facts.pool(POOL).feed, Target(facts.pool(POOL).feed.tick, "ok", "calm"), now, settle_due=True
    )
    assert ref, "a settlement due forces a write"
    _send(fork, ref[0].terms)
    _send(fork, mine[0].terms)
    head, _ = fork.head()
    from daruma_core.chain.reader import call_view

    (d,) = call_view(fork.rpc, fork.book, "decision", ("uint256",), (DECISION,), (decision_id,), head)
    assert STATUS[int(d[4])] == "settled" and d[6] is False, "settled in its window: not scored late"
    assert d[7] is True, "scored on a world price written near its horizon"
    fork.warp(86_400)
    now, facts = _facts_now(fork)
    roll = day_duty(facts.vault_day, now)
    assert roll and roll[0].terms == {"kind": "checkpoint"}
    _send(fork, roll[0].terms)
    now, facts = _facts_now(fork)
    assert facts.vault_day == now // 86_400


@pytest.mark.fork
def test_a_silent_agents_position_is_closed_out_by_the_keeper(fork: Fork) -> None:
    fork.refresh_reference()
    # a live agent first: the kernel refuses a buy when the heartbeat is half way to the dead-man timeout
    fork.send("agent", fork.vault, calldata("heartbeat", (), ()))
    p = Proposal(POOL, True, 3 * USD, 6_000, 150, False, "a position to strand")
    f = _facts(fork, p, SimulationStage.QUOTE)
    plan = derive_trade(rule(p, f), f)
    decision_id = _decide(fork, Trade(plan.pool, True, plan.amount_in, plan.min_out, plan.deadline, 0), b"strand")
    trade = Trade(plan.pool, True, plan.amount_in, plan.min_out, plan.deadline, decision_id)
    g = _facts(fork, p, SimulationStage.VAULT, trade)
    t = approve_swap(plan, decision_id, rule(p, g), g, KEY).terms["trade"]
    fork.send("agent", fork.vault, calldata("swap", ("(address,bool,uint256,uint256,uint64,uint256)",),
                                            ((t["pool"], t["buy"], t["amountIn"], t["minOut"], t["deadline"],
                                              t["decisionId"]),)))  # fmt: skip
    head, _ = fork.head()
    first_block = head
    before = read_vault(fork.rpc, fork.vault, POOL, 177, head)[0].position
    held = before.qty
    assert held > 0
    # the agent goes silent past the mandate's two-hour heartbeat timeout
    fork.warp(7_300)
    fork.refresh_reference()  # the keeper keeps the world price fresh, as its reference duty does
    now, facts = _facts_now(fork)
    whsk = [x for x in facts.positions if x.qty > 0]
    assert whsk and whsk[0].stop is StopReason.DEAD_MAN
    acts, _, _ = stop_duty(whsk, KeeperState(), now)
    assert acts and acts[0].terms["kind"] == "stopOut"
    _send(fork, acts[0].terms)
    head, _ = fork.head()
    left = read_vault(fork.rpc, fork.vault, POOL, 177, head)[0].position.qty
    assert left < held, "the keeper, a third address, closed the silent agent's position out"
    # PRD P6: the close rebuilt from the chain with the vault's own accounting, and what the protections make of it
    end, now2 = fork.head()
    closes = closed_trades(fork.rpc, fork.vault, USDT, first_block, end)
    assert [c.exit_reason for c in closes] == ["dead_man"]
    c = closes[0]
    assert c.qty == held - left
    assert c.cost == (before.cost_quote if left == 0 else before.cost_quote * c.qty // held)
    assert c.proceeds > 0 and c.closed_at <= now2
    after = read_vault(fork.rpc, fork.vault, POOL, 177, end)[0].position
    assert after.cost_quote == before.cost_quote - c.cost, "the replay leaves the position exactly where the vault does"
    (lock,) = active(build([{"method": "CooldownPeriod", "lookback_period": 30, "stop_duration": 30}]), closes,
                     [c.asset], now2, 0)  # fmt: skip
    assert lock.asset == c.asset and lock.until == c.closed_at + 1_800
    assert ACCOUNTS["keeper"] != ACCOUNTS["agent"] and ACCOUNTS["keeper"] != ACCOUNTS["owner"]


@pytest.mark.fork
def test_one_keeper_pass_reads_mints_submits_and_records(fork: Fork, tmp_path: object) -> None:
    from pathlib import Path

    from daruma_core.keeper.runner import Keeper
    from daruma_core.kernel.approval import Signer as ApprovalSigner
    from daruma_core.kernel.approval import approval_id
    from daruma_core.ledger.chain import Ledger, Signer, verify_directory

    sent: list[Approval] = []

    class Gateway:
        """Records what it is sent; every intent stays in flight until the test says otherwise."""

        def __init__(self) -> None:
            self.states: dict[str, str] = {}

        def submit(self, approval: Approval) -> dict[str, object]:
            sent.append(approval)
            intent = "0x" + f"{len(sent):064x}"
            self.states[intent] = "PENDING"
            return {"intentId": intent, "state": "PLANNED"}

        def state(self, intent_id: str) -> str:
            return self.states[intent_id]

    keeper_key = bytes(range(64, 96))
    lg = Ledger(Path(str(tmp_path)) / "keeper", Signer(bytes(range(96, 128))))
    lg.genesis(chain_id=177, vault=fork.vault, book=fork.book, policy_hash="00" * 32)
    fork.warp(86_400)  # a new day, so the day duty acts too
    k = Keeper(
        rpc=fork.rpc, gateway=Gateway(), ledger=lg, signer=ApprovalSigner(177, fork.vault, ACCOUNTS["keeper"]),
        approval_key=keeper_key, vault=fork.vault,
        target_for=lambda rpc, rec, block, now_ms, chain_id, pool, quote: Target(-301_400, "ok", "a fixed world"),
    )  # fmt: skip
    actions, _alerts = k.pass_once()
    kinds = {a.terms["kind"] for a in actions}
    assert {"refUpdate", "checkpoint"} <= kinds, kinds
    assert len(sent) == len(actions)
    for approval in sent:
        a = approval  # an Approval: its id is the keeper key's HMAC over exactly these terms
        assert a.approval_id == approval_id(keeper_key, a.signer, a.terms, a.fee_ceiling_wei, a.deadline_unix)
    entries = [lg.body_of(i) for i in range(1, lg.count())]
    assert sum(1 for e in entries if "action" in e) == len(actions)
    # the next pass while those are still in flight sends nothing twice
    again, _ = k.pass_once()
    assert len(sent) == len(actions), "an action the engine is carrying is never submitted again"
    del again

    # the price sources failing does not stop the other duties, and run() survives a failing node
    def broken(*_: object) -> Target:
        raise RuntimeError("every venue timed out")

    k.target_for = broken
    k.in_flight.clear()
    _, alerts = k.pass_once()
    assert any("could not be computed" in a.reason for a in alerts)
    real_rpc = k.rpc
    k.rpc = type(real_rpc)("http://127.0.0.1:9", timeout_s=1)
    k.run(passes=1)
    assert any("a pass failed" in str(lg.body_of(i).get("reason", "")) for i in range(lg.count()))
    k.rpc = real_rpc
    assert verify_directory(lg.dir, Signer(bytes(range(96, 128))).public_key).ok
    lg.close()


def _usdt_slot(fork: Fork, holder: str) -> str:
    """The storage slot of ``holder``'s USDT balance: found by matching the balance, not assumed."""
    from eth_hash.auto import keccak

    (bal,) = [int(fork.rpc.request("eth_call", [{"to": USDT, "data": calldata("balanceOf", ("address",), (holder,))},
                                                "latest"]), 16)]  # fmt: skip
    for index in range(64):
        slot = "0x" + keccak(bytes.fromhex(holder[2:].lower().rjust(64, "0") + hex(index)[2:].rjust(64, "0"))).hex()
        if int(fork.rpc.request("eth_getStorageAt", [USDT, slot, "latest"]), 16) == bal and bal > 0:
            return slot
    raise AssertionError("USDT's balance slot was not found in the first 64 mapping indexes")


def _entries_paused(fork: Fork) -> bool:
    return bool(int(fork.rpc.request("eth_call", [{"to": fork.vault, "data": calldata("entriesPaused", (), ())},
                                                  "latest"]), 16))  # fmt: skip


@pytest.mark.fork
def test_balances_are_reconciled_at_the_next_block(fork: Fork) -> None:
    """PRD P10: a transfer into the vault is booked and reported; a shortfall pauses entries on chain at the next
    block; the duty runs on what read_balances reads."""
    head, now = fork.head()
    before = {t.lower(): (a, b) for t, a, b in read_balances(fork.rpc, fork.vault, head)}
    assert before[USDT.lower()][0] == before[USDT.lower()][1], "the fork starts reconciled"
    assert reconcile_duty([Balance(t, a, b) for t, (a, b) in before.items()], now) == ([], [])
    assert not _entries_paused(fork)

    # someone sends 5 USDT in: booked, reported, and buying is not stopped (a 1-wei donation must not halt the vault)
    # a plain transfer, not a deposit: the vault's book does not know about it
    fork.send("owner", USDT, calldata("transfer", ("address", "uint256"), (fork.vault, 5 * 10**6)))
    head, now = fork.head()
    acts, alerts = reconcile_duty([Balance(t, a, b) for t, a, b in read_balances(fork.rpc, fork.vault, head)], now)
    assert [(a.terms["kind"], str(a.terms["token"]).lower()) for a in acts] == [("reconcile", USDT.lower())]
    assert "was sent into the vault" in alerts[0].reason
    _send(fork, acts[0].terms)
    head, _ = fork.head()
    after = {t.lower(): (a, b) for t, a, b in read_balances(fork.rpc, fork.vault, head)}
    assert after[USDT.lower()][0] == after[USDT.lower()][1] == before[USDT.lower()][0] + 5 * 10**6
    assert not _entries_paused(fork)

    # 7 USDT leave outside the book (written into the token's storage, as a hostile token could): paused next block
    slot = _usdt_slot(fork, fork.vault)
    actual = after[USDT.lower()][0]
    fork.rpc.request("anvil_setStorageAt", [USDT, slot, "0x" + hex(actual - 7 * 10**6)[2:].rjust(64, "0")])
    fork.rpc.request("evm_mine", [])
    head, now = fork.head()
    acts, alerts = reconcile_duty([Balance(t, a, b) for t, a, b in read_balances(fork.rpc, fork.vault, head)], now)
    assert [a.terms["kind"] for a in acts] == ["reconcile"] and "entries pause on chain now" in alerts[0].reason
    _send(fork, acts[0].terms)
    paused_at, _ = fork.head()
    assert paused_at == head + 1, "the reconcile landed in the block after the one that showed the shortfall"
    assert _entries_paused(fork)
