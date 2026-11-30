"""The agent loop end to end on a fork of HSK Chain testnet (X8a): the stack deployed by its own tools, the gateway as
its own process, and the loop run cycle by cycle. Everything it claims is read back from the chain: the heartbeat on
time and not before, one heartbeat after downtime with the missed periods counted, every step isolated from a gateway
that is down, a decision opened from a spread view whose action is trade and taken to settlement over later cycles,
and the kill switch stopping every send."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from daruma_core.agent.loop import Agent, heartbeat_interval
from daruma_core.chain.reader import Rpc, call_view, view
from daruma_core.chain.vault import Mandate
from daruma_core.ledger.chain import verify_directory
from daruma_core.ledger.replay import replay_directory
from daruma_core.spine.__main__ import assemble, parser
from fork import anvil
from stack import Stack, build_testnet_stack, free_port
from test_deploy import TESTNET_BLOCK, TESTNET_RPC, _warp_past
from test_spine_fork import DECISION

PORT = 18_690


@pytest.fixture(scope="module")
def chain() -> Iterator[Rpc]:
    proc, rpc = anvil(PORT, TESTNET_RPC, TESTNET_BLOCK, 133)
    rpc.request("anvil_setBlockTimestampInterval", [2])
    try:
        yield rpc
    finally:
        proc.terminate()


def _agent(stack: Stack, record: Path, view_path: Path, gateway: str | None = None) -> Agent:
    args = stack.args(record, "--amount", "3", "--horizon-s", "600")
    if gateway is not None:
        args[args.index("--gateway") + 1] = gateway
    x = assemble(parser().parse_args(args))

    # the fork's clock runs ahead of the wall clock once warped: the loop reads time from the chain it acts on
    def chain_clock() -> float:
        return float(int(x.rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16))

    return Agent(x=x, state_dir=record, spread_view=view_path, kill_file=record / "STOP", clock=chain_clock)


def _last_heartbeat(chain: Rpc, vault: str) -> int:
    return int(view(chain, vault, "riskState", "latest")[10])


def _warp(chain: Rpc, seconds: int) -> None:
    head = int(chain.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
    _warp_past(chain, f"waiting until {head + seconds}")


@pytest.mark.fork
def test_the_loop_runs_every_duty_on_time_and_survives_what_fails(chain: Rpc, tmp_path: Path) -> None:
    stack = build_testnet_stack(chain, PORT, tmp_path)
    vault = str(stack.data["contracts"]["vault"])  # type: ignore[index]
    record = tmp_path / "record"
    view_path = tmp_path / "spread.json"
    try:
        agent = _agent(stack, record, view_path)
        (m,) = view(chain, vault, "currentMandate", "latest")
        interval = heartbeat_interval(Mandate(*m).heartbeat_timeout)
        # 1. the first cycle: appointing the agent started its heartbeat clock, so none is due yet; the keeper's pass
        #    runs and no decision opens (no spread view), all of it recorded
        first = agent.cycle()
        steps = first["steps"]
        beat = _last_heartbeat(chain, vault)
        assert steps["heartbeat"]["ok"], steps
        assert steps["heartbeat"]["result"] == {"sent": False, "last": beat, "next": beat + interval}
        assert steps["keeper"]["ok"], steps["keeper"]
        assert steps["decision"]["result"] == {"open": False, "why": "no spread view: the recorder has not written one"}
        assert json.loads((record / "agent.json").read_text(encoding="utf-8"))["block"] == first["block"]

        # 2. one interval later: the heartbeat is sent, and the vault's lastHeartbeat moves on chain
        _warp(chain, interval + 5)
        second = agent.cycle()
        assert second["steps"]["heartbeat"]["result"]["sent"] is True, second["steps"]
        assert second["steps"]["heartbeat"]["result"]["missedPeriods"] == 0
        assert _last_heartbeat(chain, vault) > beat
        beat = _last_heartbeat(chain, vault)
        chain.request("evm_mine", [])
        assert agent.cycle()["steps"]["heartbeat"]["result"]["sent"] is False, "not again inside the interval"

        # 3. downtime of five intervals: one heartbeat, four periods recorded as missed
        _warp(chain, 5 * interval + 5)
        third = agent.cycle()
        hb = third["steps"]["heartbeat"]["result"]
        assert hb["sent"] is True and hb["missedPeriods"] == 4, hb
        assert _last_heartbeat(chain, vault) > beat

        # 4. the agent's engine unreachable: the heartbeat step fails, the cycle still runs the rest and records it
        down = _agent(stack, tmp_path / "record-down", view_path, gateway=f"http://127.0.0.1:{free_port()}")
        _warp(chain, interval + 5)
        failed = down.cycle()
        assert failed["steps"]["heartbeat"]["ok"] is False
        assert failed["steps"]["decision"]["ok"] is True
        down.x.close()

        # 5. a spread view whose action is trade: a decision opens and is taken to settlement over later cycles
        pool = next(iter(stack.data["pools"]))  # type: ignore[call-overload]
        now_ms = int(agent.clock() * 1000)
        row = {"pool": pool, "action": "trade", "edge_buy_bps": "300", "edge_sell_bps": "-300"}
        view_path.write_text(json.dumps({"atMs": now_ms, "chainId": 133, "rows": [row]}), encoding="utf-8")
        opened = agent.cycle()["steps"]["decision"]
        assert opened["ok"] and opened["result"]["open"] is True and "action trade" in opened["result"]["opened"], (
            opened
        )
        for _ in range(12):
            if not (record / "decision.json").exists():
                break
            state = json.loads((record / "decision.json").read_text(encoding="utf-8"))
            if state["step"] == "settle":
                _warp(chain, 660)
            else:
                chain.request("evm_mine", [])
            agent.cycle()
        archived = list((record / "decisions").glob("*.json"))
        assert len(archived) == 1, "the decision ran to its end and was archived"
        decision_id = json.loads(archived[0].read_text(encoding="utf-8"))["decision_id"]
        book = str(stack.data["contracts"]["book"])  # type: ignore[index]
        (d,) = call_view(chain, book, "decision", ("uint256",), (DECISION,), (decision_id,), "latest")
        assert int(d[4]) == 3, "the book shows the decision settled"

        # 6. the kill switch: nothing sent, and the loop says so
        (record / "STOP").write_text("", encoding="utf-8")
        agent_address = agent.x.agent
        nonce = chain.request("eth_getTransactionCount", [agent_address, "latest"])
        _warp(chain, interval + 5)
        stopped = agent.cycle()
        assert "kill switch" in stopped["stopped"]
        assert chain.request("eth_getTransactionCount", [agent_address, "latest"]) == nonce
        agent.x.close()
        assert verify_directory(record).ok
        assert replay_directory(record).ok
    finally:
        stack.stop()
        time.sleep(0.5)
