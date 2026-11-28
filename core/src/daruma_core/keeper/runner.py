"""The keeper's loop: read the chain, run the duties, mint the keeper's own approvals, hand them to the keeper's
engine in the gateway, and record every action, its final state and every alert in the keeper's own ledger.

The keeper's approvals are signed with the keeper's approval key, never the risk kernel's, and the gateway's keeper
engine accepts only the keeper's calls (``gateway/src/engine/calls.ts`` ``KEEPER_KINDS``). On mainnet the reference
comes from the fused venues, recorded as a ``reference`` entry; on testnet from the testnet pool's own average.

The keeper is the liveness guard (PRD V11), so it must not stop: each duty runs on its own, a failure in one (the
price sources, the gateway, the node) is recorded as an alert and never skips another, and ``run`` survives every
error. An action already in flight is never submitted again until the engine has settled it, and its approval's
deadline is bucketed, so the same terms within a window carry the same approval id and the gateway returns the same
intent.
"""

from __future__ import annotations

import contextlib
import json
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Protocol

from daruma_core.chain.reader import Block, KeeperFacts, Rpc, read_keeper_facts
from daruma_core.hashing import content_hash
from daruma_core.keeper.duties import (
    Action,
    Alert,
    KeeperState,
    Target,
    day_duty,
    reference_duty,
    settlement_duty,
    stop_duty,
    watch,
)
from daruma_core.kernel.approval import Approval, Signer, approve
from daruma_core.ledger.chain import Ledger
from daruma_core.ledger.recorder import Recorder
from daruma_core.reference import snapshot, testnet, venues
from daruma_core.reference.fuse import fuse

FEE_CEILING_WEI = 10**17
DEADLINE_BUCKET_S = 600
ALERT_REPEAT_S = 1_800
"""An alert still in force is recorded again after this long, so the record shows it lasted."""
TERMINAL = frozenset({"FINAL", "FINAL_REVERTED", "REJECTED", "EXPIRED_UNSENT", "CANCELLED", "CONFLICT"})


class GatewayError(RuntimeError):
    pass


class Submitter(Protocol):
    def submit(self, approval: Approval) -> dict[str, Any]: ...

    def state(self, intent_id: str) -> str: ...


@dataclass
class GatewayClient:
    """The gateway's keeper routes: ``POST /v1/keeper/intents`` (idempotent by approval id) and the intent's state."""

    url: str
    token: str
    timeout_s: float = 20.0

    def _call(self, method: str, path: str, body: dict[str, Any] | None, key: str | None = None) -> dict[str, Any]:
        headers = {"content-type": "application/json", "authorization": f"Bearer {self.token}",
                   "user-agent": "daruma-keeper/0.1"}  # fmt: skip
        if key is not None:
            headers["idempotency-key"] = key
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(f"{self.url}{path}", data, headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as res:
                answer = json.loads(res.read())
        except urllib.error.HTTPError as error:
            raise GatewayError(f"HTTP {error.code}: {error.read()[:300].decode('utf-8', 'replace')}") from error
        except (OSError, ValueError) as error:
            raise GatewayError(str(error)) from error
        if not isinstance(answer, dict):
            raise GatewayError("the gateway's answer is not an object")
        return answer

    def submit(self, approval: Approval) -> dict[str, Any]:
        return self._call("POST", "/v1/keeper/intents", approval.request(), approval.approval_id)

    def state(self, intent_id: str) -> str:
        answer = self._call("GET", f"/v1/keeper/intents/{intent_id}", None)
        return str(answer.get("intent", {}).get("state", ""))


def world_target(rpc: Rpc, recorder: Recorder, block: Block, now_ms: int, chain_id: int, pool: str) -> Target:
    """The tick the reference should follow: the fused venues on mainnet (recorded), the pool's own average on
    testnet."""
    if chain_id == testnet.TESTNET_CHAIN_ID:
        t = testnet.testnet_reference(rpc, pool, block)
        return Target(t.tick, "testnet" if t.tick is not None else "down", f"{t.label}: {t.why}")
    books, failed = venues.read_all()
    ref = fuse(books, now_ms, Decimal(20), "BUY")
    apro = snapshot.read_apro(rpc, block, now_ms // 1000, ref.mid)
    snap, ref, h = snapshot.take(books, failed, apro, now_ms, Decimal(20), "BUY")
    recorder.reference(snap, h)
    tick = snap["result"]["tick"]
    return Target(None if tick is None else int(tick), ref.state.value, ref.why)


@dataclass
class Keeper:
    rpc: Rpc
    gateway: Submitter
    ledger: Ledger
    signer: Signer
    approval_key: bytes
    vault: str
    pool: str
    pass_every_s: int = 30
    target_for: Callable[[Rpc, Recorder, Block, int, int, str], Target] = world_target
    state: KeeperState = field(default_factory=KeeperState)
    last_pass: int = 0
    in_flight: dict[str, str] = field(default_factory=dict)
    """Terms key to the intent the engine is carrying for it."""
    alerts_seen: dict[str, int] = field(default_factory=dict)

    def _alert(self, al: Alert, block: str) -> None:
        key = f"{al.kind}:{al.reason.split(':')[0]}"
        if al.at - self.alerts_seen.get(key, -ALERT_REPEAT_S) >= ALERT_REPEAT_S:
            self.ledger.append("keeper", {"alert": al.kind, "reason": al.reason, "at": al.at, "block": block})
            self.alerts_seen[key] = al.at

    def _settle_in_flight(self, block: str) -> None:
        for key, intent in list(self.in_flight.items()):
            try:
                state = self.gateway.state(intent)
            except GatewayError as error:
                self._alert(Alert("gateway", f"the state of intent {intent} could not be read: {error}", 0), block)
                continue
            if state in TERMINAL:
                self.ledger.append("keeper", {"final": state, "intentId": intent, "block": block})
                del self.in_flight[key]

    def _submit(self, a: Action, now: int, block: str) -> None:
        key = content_hash(a.terms)
        if key in self.in_flight:
            return  # the engine is carrying it: never a second transaction for the same call
        deadline = (now // DEADLINE_BUCKET_S + 2) * DEADLINE_BUCKET_S
        approval = approve(a.terms, self.signer, FEE_CEILING_WEI, deadline, self.approval_key,
                           ruling_id="keeper:" + key[:32])  # fmt: skip
        outcome: dict[str, Any]
        try:
            answer = self.gateway.submit(approval)
            intent = str(answer.get("intentId", ""))
            outcome = {"submitted": True, "intentId": intent, "state": answer.get("state")}
            if intent and answer.get("state") not in TERMINAL:
                self.in_flight[key] = intent
        except GatewayError as error:
            outcome = {"submitted": False, "error": str(error)}
        self.ledger.append("keeper", {"action": a.terms, "reason": a.reason, "approvalId": approval.approval_id,
                                      "outcome": outcome, "block": block})  # fmt: skip

    def pass_once(self, now_s: int | None = None) -> tuple[list[Action], list[Alert]]:
        """One pass at the latest block: every duty on its own, every call submitted once, everything recorded."""
        block = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        at: str = block["hash"]
        now = int(block["timestamp"], 16) if now_s is None else now_s
        self._settle_in_flight(at)
        facts: KeeperFacts = read_keeper_facts(self.rpc, self.vault, self.pool, at)
        alerts: list[Alert] = []
        settle, late = settlement_duty(facts.open_decisions, now, facts.oldest_open)
        alerts += late
        try:
            target = self.target_for(self.rpc, Recorder(self.ledger), at, now * 1000, self.signer.chain_id, self.pool)
        except Exception as error:  # the price sources failing must not stop the stops, settlements or the day
            target = Target(None, "down", f"the reference could not be computed: {error}")
        ref_actions, ref_alerts = reference_duty(self.pool, facts.feed, target, now, settle_due=bool(settle))
        stops, stop_alerts, self.state = stop_duty(facts.positions, self.state, now)
        alerts += ref_alerts + stop_alerts
        # the reference first: a settlement this pass needs it written near its horizon
        actions = ref_actions + settle + day_duty(facts.vault_day, now) + stops
        alerts += watch(
            agent_heartbeat=facts.agent_heartbeat, heartbeat_timeout=facts.heartbeat_timeout, spot_tick=facts.spot_tick,
            ref_tick=facts.ref_tick, ref_fresh=facts.ref_fresh, max_ref_dev=facts.max_ref_dev,
            keeper_last_pass=self.last_pass, pass_every_s=self.pass_every_s, now=now,
        )  # fmt: skip
        for a in actions:
            self._submit(a, now, at)
        for al in alerts:
            self._alert(al, at)
        self.last_pass = now
        return actions, alerts

    def run(self, passes: int | None = None) -> None:
        """Pass after pass; any failure is recorded and the next pass runs."""
        n = 0
        while passes is None or n < passes:
            try:
                self.pass_once()
            except Exception as error:  # the liveness guard must outlive any single failure
                with contextlib.suppress(Exception):  # the record failing must not stop the guard either
                    self.ledger.append("keeper", {"alert": "keeper", "reason": f"a pass failed: {error}",
                                                  "at": int(time.time())})  # fmt: skip
            n += 1
            time.sleep(self.pass_every_s)
