"""The agent's loop (MASTER-PLAN X8a; ARCHITECTURE section 6; PRD V11, V14): one cycle per new block, the same code
on paper, testnet and mainnet.

Each cycle runs, in order, every step isolated from the others so one failing never stops the rest (ARCHITECTURE
5.16): the kill switch first; the keeper's duties (references, settlements, stops); the heartbeat when a third of the
vault's timeout has passed; the arbitrage pass; and the directional step, which takes the open decision a step
further, or opens one only when the recorder's spread view says a pool's action is ``trade`` (an action only a
hypothesis that survived its kill tests can give); and last, the engine's events carried into the record, so a fill
sent this cycle (an owner's rule, an arbitrage, a keeper's exit) is in the record by the cycle's end rather than at
the next decision's close (AR6). Each cycle's outcome is written to ``agent.json``.
"""

from __future__ import annotations

import json
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from decimal import Decimal
from pathlib import Path
from typing import Any

from daruma_core.arbitrage.run import once as arbitrage_once
from daruma_core.chain.reader import view
from daruma_core.chain.vault import Mandate
from daruma_core.keeper.runner import GatewayError
from daruma_core.kernel.approval import approve
from daruma_core.ledger.bridge import Bridge
from daruma_core.ledger.recorder import Recorder
from daruma_core.rules.runner import rules_once
from daruma_core.spine.__main__ import Assembly
from daruma_core.spine.run import Plan

DEFAULT_INTERVAL_S = 600
"""How often a heartbeat is sent when the vault sets no timeout (no dead-man switch): still often enough for the live
header's "agent alive" (PRD V14)."""
HEARTBEAT_TTL_S = 600
VIEW_MAX_AGE_MS = 180_000
"""A spread view older than this is not acted on: the recorder writes one a minute (the desk's own stale limit)."""
DONE = frozenset({"INCLUDED", "SAFE", "FINAL"})
FAILED = frozenset({"INCLUDED_REVERTED", "FINAL_REVERTED", "REJECTED", "EXPIRED_UNSENT", "CANCELLED", "CONFLICT"})
WAIT_S = 300
DECISION_PERIOD_S = 3_600
"""With no decision open and no trade signalled, the agent still takes a decision this often: it measures the odds
of the pool's move from its history, the kernel rules, and the result, a trade or the decision not to trade, is
committed, revealed and settled on chain (PRD V4'). Found missing by the independent audit, 2026-12-02: on testnet
no decision was ever taken unless an operator started one."""
PERIODIC_TEXT = (
    "Hourly look at the pool. No hypothesis has survived its tests, so no edge is claimed; the kernel rules on a "
    "buy at the owner's limit."
)
MAX_OUTAGE_WAIT_S = 60.0
"""The longest the loop waits between tries while the chain cannot be read."""


# ------------------------------------------------------------------------------------------------ pure rules


def heartbeat_interval(timeout_s: int) -> int:
    """A third of the vault's timeout, so one missed send never reaches it; the default when there is none."""
    return timeout_s // 3 if timeout_s > 0 else DEFAULT_INTERVAL_S


def heartbeat_due(now: int, last: int, timeout_s: int) -> tuple[bool, int]:
    """Whether a heartbeat is due, and how many whole periods were missed before it (after downtime): one heartbeat is
    sent and the missed ones are recorded, never replayed (``eliza §3.12``)."""
    interval = heartbeat_interval(timeout_s)
    age = now - last
    if last == 0 or age >= interval:
        return True, max(0, age // interval - 1) if last else 0
    return False, 0


def trigger(view_doc: dict[str, Any] | None, chain_id: int, now_ms: int) -> tuple[dict[str, Any] | None, str]:
    """The pool to open a decision on, from the recorder's spread view, or why there is none."""
    if view_doc is None:
        return None, "no spread view: the recorder has not written one"
    if now_ms - int(view_doc.get("atMs", 0)) > VIEW_MAX_AGE_MS:
        return None, f"the spread view is {(now_ms - int(view_doc['atMs'])) // 1000} s old, older than its limit"
    if int(view_doc.get("chainId", 0)) != chain_id:
        return None, f"the spread view is chain {view_doc.get('chainId')}'s, not chain {chain_id}'s"
    rows = [r for r in view_doc.get("rows", []) if r.get("action") == "trade"]
    if not rows:
        actions = sorted({str(r.get("action")) for r in view_doc.get("rows", [])})
        return None, f"no pool's action is trade ({', '.join(actions) or 'no rows'}): no hypothesis has survived"
    buys = [r for r in rows if Decimal(str(r["edge_buy_bps"])) >= Decimal(str(r["edge_sell_bps"]))]
    if not buys:
        # the vault buys with the quote and sells through the keeper's exits and stops; a sell signal opens nothing
        return None, "the only tradeable signals are sells: exits are the keeper's, so nothing opens"
    best = max(buys, key=lambda r: Decimal(str(r["edge_buy_bps"])))
    return best, f"{best['pool']}: action trade, edge {Decimal(str(best['edge_buy_bps'])):.1f} bp after costs"


# ------------------------------------------------------------------------------------------------ the loop


@dataclass
class Agent:
    x: Assembly
    state_dir: Path
    spread_view: Path
    kill_file: Path
    clock: Callable[[], float] = time.time

    @property
    def status_path(self) -> Path:
        return self.state_dir / "agent.json"

    @property
    def decision_path(self) -> Path:
        return self.state_dir / "decision.json"

    def _step(self, out: dict[str, Any], name: str, fn: Callable[[], Any]) -> None:
        try:
            out[name] = {"ok": True, "result": fn()}
        except Exception as error:
            out[name] = {"ok": False, "error": f"{type(error).__name__}: {error}"}

    def cycle(self) -> dict[str, Any]:
        rpc = self.x.rpc
        block = int(rpc.request("eth_blockNumber", []), 16)
        status: dict[str, Any] = {"atMs": int(self.clock() * 1000), "block": block, "steps": {}}
        if self.kill_file.exists():
            status["stopped"] = f"the kill switch {self.kill_file.name} is present: nothing is sent"
            self._write(status)
            return status
        steps = status["steps"]
        self._step(steps, "keeper", self.keeper)
        self._step(steps, "heartbeat", lambda: self.heartbeat(block))
        if self.x.executor:
            self._step(steps, "arbitrage", lambda: self.arbitrage().summary())
        self._step(steps, "rules", self.rules)
        self._step(steps, "decision", self.decision)
        self._step(steps, "record", self.record)
        self._write(status)
        return status

    def _write(self, status: dict[str, Any]) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.status_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(status, indent=2, default=str) + "\n", encoding="utf-8", newline="\n")
        tmp.replace(self.status_path)

    # ------------------------------------------------------------------------------------------- the steps
    def keeper(self) -> dict[str, Any]:
        actions, alerts = self.x.keeper.pass_once()
        return {"actions": [a.reason for a in actions], "alerts": [f"{a.kind}: {a.reason}" for a in alerts]}

    def heartbeat(self, block: int) -> dict[str, Any]:
        rpc, vault = self.x.rpc, self.x.vault
        (m,) = view(rpc, vault, "currentMandate", block)
        timeout = Mandate(*m).heartbeat_timeout
        last = int(view(rpc, vault, "riskState", block)[10])
        now = int(rpc.request("eth_getBlockByNumber", [hex(block), False])["timestamp"], 16)
        due, missed = heartbeat_due(now, last, timeout)
        if not due:
            return {"sent": False, "last": last, "next": last + heartbeat_interval(timeout)}
        spine = self.x.spine
        a = approve({"kind": "heartbeat"}, spine.signer(), spine.ceiling("heartbeat"), now + HEARTBEAT_TTL_S,
                    self.x.approval_key, "agent:heartbeat:" + secrets.token_hex(8))  # fmt: skip
        tx = self._send(a)
        return {"sent": True, "tx": tx, "missedPeriods": missed, "previous": last}

    def arbitrage(self) -> Any:
        assert self.x.executor is not None
        return arbitrage_once(self.x.rpc, self.x.chain, self.x.vault, self.x.executor, self.x.agent,
                              Recorder(self.x.record), self.x.approval_key, self.x.agent_gw)  # fmt: skip

    def rules(self) -> list[dict[str, Any]]:
        """The owner's signed rules (HUMAN 14): each with why it waits, and at most one fill sent this cycle."""
        spine = self.x.spine
        outcomes = rules_once(self.x.rpc, self.x.chain, self.x.vault, self.x.agent, Recorder(self.x.record),
                              self.x.approval_key, spine.signer(), spine.ceiling("ruleFill"), self.x.agent_gw,
                              self._send)  # fmt: skip
        return [{"rule": o.rule_id, "sent": o.sent, "why": o.why} for o in outcomes]

    def record(self) -> dict[str, Any]:
        """The engine's events since the last one recorded, carried in (idempotent: the spine's close does the same)."""
        bridge = Bridge(self.x.record, self.x.chain)
        written = bridge.carry(self.x.agent_gw.events(bridge.last_seq))
        return {"carried": written, "through": bridge.last_seq}

    def decision(self) -> dict[str, Any]:
        if self.decision_path.exists():
            spine = self.x.spine_at(self.decision_path, self._plan_of(self.decision_path))
            step = spine.run()
            if step == "done":
                self._archive()
            return {"open": True, "step": step}
        doc = None
        if self.spread_view.exists():
            doc = json.loads(self.spread_view.read_text(encoding="utf-8"))
        row, why = trigger(doc, self.x.chain, int(self.clock() * 1000))
        if row is None:
            return self.periodic(why)
        plan = replace(self.x.plan, pool=str(row["pool"]), edge_bps=int(Decimal(str(row["edge_buy_bps"]))))
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / "decision-plan.json").write_text(
            json.dumps({"pool": plan.pool, "edgeBps": plan.edge_bps, "why": why}) + "\n", encoding="utf-8"
        )
        step = self.x.spine_at(self.decision_path, plan).run()
        return {"open": True, "opened": why, "step": step}

    @property
    def last_opened_path(self) -> Path:
        return self.state_dir / "last-decision.json"

    def periodic(self, why: str) -> dict[str, Any]:
        """No trade signalled: open the hourly decision when one is due, else say when it is."""
        now = int(self.clock())
        last = 0
        if self.last_opened_path.exists():
            last = int(json.loads(self.last_opened_path.read_text(encoding="utf-8"))["at"])
        if now - last < DECISION_PERIOD_S:
            return {"open": False, "why": why, "nextLookAt": last + DECISION_PERIOD_S}
        plan = replace(self.x.plan, edge_bps=0, text=PERIODIC_TEXT)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / "decision-plan.json").write_text(
            json.dumps({"pool": plan.pool, "edgeBps": 0, "why": "the hourly look", "text": PERIODIC_TEXT}) + "\n",
            encoding="utf-8",
        )
        self.last_opened_path.write_text(json.dumps({"at": now}) + "\n", encoding="utf-8")
        step = self.x.spine_at(self.decision_path, plan).run()
        return {"open": True, "opened": "the hourly look", "step": step}

    def _plan_of(self, _path: Path) -> Plan:
        plan_file = self.state_dir / "decision-plan.json"
        if not plan_file.exists():
            return self.x.plan
        p = json.loads(plan_file.read_text(encoding="utf-8"))
        return replace(self.x.plan, pool=p["pool"], edge_bps=int(p["edgeBps"]), text=p.get("text", self.x.plan.text))

    def _archive(self) -> None:
        s = json.loads(self.decision_path.read_text(encoding="utf-8"))
        done = self.state_dir / "decisions"
        done.mkdir(exist_ok=True)
        self.decision_path.replace(done / f"{s.get('decision_id', 'unknown')}.json")
        (self.state_dir / "decision-plan.json").unlink(missing_ok=True)

    def _send(self, a: Any) -> str:
        gw = self.x.agent_gw
        intent = str(gw.submit(a)["intentId"])
        deadline = self.clock() + WAIT_S
        while self.clock() < deadline:
            state = gw.state(intent)
            if state in DONE:
                h = gw.tx_hash(intent)
                if h is None:
                    raise GatewayError(f"intent {intent} is {state} with no included attempt")
                return h
            if state in FAILED:
                raise GatewayError(f"intent {intent} ended {state}")
            time.sleep(1)
        raise GatewayError(f"intent {intent} was not included within {WAIT_S} s", retryable=True)

    def run(self, cycles: int | None = None, poll_s: float = 1.0) -> None:
        """A cycle at every new block, until ``cycles`` have run (forever when None).

        Nothing the chain does ends the loop: each step is isolated inside a cycle, and a failure outside the steps (the
        node down, a 503, a refused head read) is written to ``agent.json`` and waited out, the wait doubling from
        ``poll_s`` to ``MAX_OUTAGE_WAIT_S``. Found in X9 on 2026-12-02: one HTTP 503 on the head read ended the run.
        """
        last = -1
        n = 0
        wait = poll_s
        while cycles is None or n < cycles:
            try:
                block = int(self.x.rpc.request("eth_blockNumber", []), 16)
                if block != last:
                    self.cycle()
                    last = block
                    n += 1
                else:
                    time.sleep(poll_s)
                wait = poll_s
            except Exception as error:  # the loop outlives any one failure; it is recorded, never swallowed
                self._write({"atMs": int(self.clock() * 1000), "block": last, "steps": {},
                             "outage": f"{type(error).__name__}: {error}", "retryInS": wait})  # fmt: skip
                time.sleep(wait)
                wait = min(wait * 2, MAX_OUTAGE_WAIT_S)
