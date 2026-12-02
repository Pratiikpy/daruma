"""The agent loop's rules (X8a): when the heartbeat is due and what it records after downtime, and when a decision
opens from the recorder's spread view."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from daruma_core.agent.loop import DEFAULT_INTERVAL_S, VIEW_MAX_AGE_MS, heartbeat_due, heartbeat_interval, trigger

NOW_MS = 1_800_000_000_000


def test_the_heartbeat_comes_at_a_third_of_the_timeout() -> None:
    assert heartbeat_interval(3_600) == 1_200
    assert heartbeat_interval(0) == DEFAULT_INTERVAL_S
    assert heartbeat_due(10_000, 10_000 - 1_199, 3_600) == (False, 0)
    assert heartbeat_due(10_000, 10_000 - 1_200, 3_600) == (True, 0)


def test_the_first_heartbeat_is_due_at_once() -> None:
    assert heartbeat_due(10_000, 0, 3_600) == (True, 0)


def test_after_downtime_one_is_sent_and_the_missed_periods_are_counted() -> None:
    # down for five intervals and a bit: one heartbeat now, four periods recorded as missed
    assert heartbeat_due(10_000, 10_000 - 5 * 1_200 - 7, 3_600) == (True, 4)
    assert heartbeat_due(10_000, 10_000 - 2 * 1_200, 3_600) == (True, 1)


def _row(action: str, buy: str = "12.5", sell: str = "-30", pool: str = "0xPool") -> dict[str, Any]:
    return {"pool": pool, "action": action, "edge_buy_bps": buy, "edge_sell_bps": sell}


def _view(*rows: dict[str, Any], age_ms: int = 1_000, chain: int = 177) -> dict[str, Any]:
    return {"atMs": NOW_MS - age_ms, "chainId": chain, "rows": list(rows)}


def test_nothing_opens_without_a_fresh_view_of_the_same_chain() -> None:
    assert trigger(None, 177, NOW_MS) == (None, "no spread view: the recorder has not written one")
    row, why = trigger(_view(_row("trade"), age_ms=VIEW_MAX_AGE_MS + 1), 177, NOW_MS)
    assert row is None and "older than its limit" in why
    row, why = trigger(_view(_row("trade"), chain=133), 177, NOW_MS)
    assert row is None and "chain 133's" in why


def test_nothing_opens_when_no_hypothesis_has_survived() -> None:
    row, why = trigger(_view(_row("watch"), _row("stand down")), 177, NOW_MS)
    assert row is None
    assert why == "no pool's action is trade (stand down, watch): no hypothesis has survived"


def test_the_best_buy_opens_and_a_sell_signal_opens_nothing() -> None:
    row, why = trigger(_view(_row("trade", "5", pool="0xA"), _row("trade", "9.25", pool="0xB")), 177, NOW_MS)
    assert row is not None and row["pool"] == "0xB"
    assert why == "0xB: action trade, edge 9.2 bp after costs"
    row, why = trigger(_view(_row("trade", buy="-40", sell="15")), 177, NOW_MS)
    assert row is None and "sells" in why


def test_each_cycle_carries_the_engines_events_into_the_record_once(tmp_path: Path) -> None:
    """AR6 (testnet X9, 2026-12-02): an owner's rule filled mid-run reached the record only at the next decision's
    close. The cycle's record step carries the engine's events in, resuming after the last one recorded."""
    import json
    from types import SimpleNamespace

    from daruma_core.agent.loop import Agent
    from daruma_core.ledger.bridge import GatewayEvent
    from daruma_core.ledger.chain import Ledger
    from daruma_core.ledger.chain import Signer as LedgerSigner

    ledger = Ledger(tmp_path / "record", LedgerSigner(bytes(range(32))))
    ledger.genesis(chain_id=133, vault="0x" + "11" * 20, book="0x" + "22" * 20, policy_hash="ab" * 32)
    state = {"intentId": "0x" + "33" * 32, "from": "PLANNED", "to": "VERIFIED", "reason": "terms match the call"}
    stream = [GatewayEvent(4, "attempt.signed", "{}"), GatewayEvent(5, "intent.state", json.dumps(state))]
    asked: list[int] = []

    class Gw:
        def events(self, after: int) -> list[GatewayEvent]:
            asked.append(after)
            return [e for e in stream if e.seq > after]

    agent = Agent(SimpleNamespace(record=ledger, chain=133, agent_gw=Gw()), tmp_path, tmp_path / "v.json",  # type: ignore[arg-type]
                  tmp_path / "STOP")  # fmt: skip
    assert agent.record() == {"carried": 1, "through": 5}
    assert agent.record() == {"carried": 0, "through": 5}
    assert asked == [0, 5]
    assert ledger.kind_of(ledger.count() - 1) == "intent" and ledger.count() == 2
    ledger.close()


def test_the_loop_outlives_the_node_going_down(tmp_path: Path) -> None:
    """X9, 2026-12-02: one HTTP 503 on the head read ended the unattended run. The loop now writes the outage to
    agent.json, waits it out with a doubling wait, and carries on when the node answers again."""
    import json
    from types import SimpleNamespace

    from daruma_core.agent import loop
    from daruma_core.agent.loop import Agent
    from daruma_core.chain.reader import ChainError

    answers: list[object] = [ChainError("eth_blockNumber: HTTP 503 from the node"), OSError("refused"), "0x10", "0x11"]

    class Rpc:
        def request(self, method: str, params: list[object]) -> object:
            assert method == "eth_blockNumber"
            a = answers.pop(0) if answers else "0x11"
            if isinstance(a, Exception):
                raise a
            return a

    slept: list[float] = []
    agent = Agent(SimpleNamespace(rpc=Rpc()), tmp_path, tmp_path / "v.json", tmp_path / "STOP", clock=lambda: 1.0)  # type: ignore[arg-type]
    cycles: list[int] = []
    agent.cycle = lambda: cycles.append(1) or {}  # type: ignore[method-assign]
    real_sleep = loop.time.sleep
    loop.time.sleep = slept.append  # type: ignore[assignment]
    try:
        seen: list[dict[str, object]] = []
        real_write = agent._write
        agent._write = lambda status: (seen.append(status), real_write(status))  # type: ignore[method-assign]
        agent.run(cycles=2, poll_s=1.0)
    finally:
        loop.time.sleep = real_sleep  # type: ignore[assignment]
    assert len(cycles) == 2, "both cycles ran once the node answered"
    assert slept[:2] == [1.0, 2.0], "the wait doubles while the node is down"
    assert [s.get("outage", "")[:10] for s in seen] == ["ChainError", "OSError: r"]
    assert json.loads((tmp_path / "agent.json").read_text())["outage"].startswith("OSError")


def test_with_no_trade_signalled_a_decision_is_still_taken_every_hour(tmp_path: Path) -> None:
    """Independent audit 2026-12-02: on testnet no decision was ever taken unless an operator started one. With no
    trade signalled the agent now opens the hourly look (its odds measured, the kernel ruling, the outcome committed
    either way), and not again until the hour has passed."""
    import dataclasses
    import json
    from types import SimpleNamespace

    from daruma_core.agent.loop import DECISION_PERIOD_S, PERIODIC_TEXT, Agent

    opened: list[Any] = []

    class Spine:
        def __init__(self, plan: Any) -> None:
            self.plan = plan

        def run(self) -> str:
            opened.append(self.plan)
            return "waiting until 99"

    now = [1_800_000_000.0]
    plan = dataclasses.make_dataclass("Plan", ["pool", "edge_bps", "text"])("0xpool", 100, "the operator's words")
    x = SimpleNamespace(chain=133, plan=plan)
    x.spine_at = lambda path, plan: Spine(plan)
    agent = Agent(x, tmp_path, tmp_path / "no-view.json", tmp_path / "STOP", clock=lambda: now[0])  # type: ignore[arg-type]

    first = agent.decision()
    assert first["open"] is True and first["opened"] == "the hourly look"
    assert opened[0].edge_bps == 0 and opened[0].text == PERIODIC_TEXT, "no edge claimed, its own words"
    assert json.loads((tmp_path / "decision-plan.json").read_text())["text"] == PERIODIC_TEXT

    (tmp_path / "decision-plan.json").unlink()  # the decision has closed and been archived
    now[0] += DECISION_PERIOD_S - 1
    early = agent.decision()
    assert early["open"] is False and early["nextLookAt"] == 1_800_000_000 + DECISION_PERIOD_S
    now[0] += 1
    assert agent.decision()["open"] is True and len(opened) == 2
