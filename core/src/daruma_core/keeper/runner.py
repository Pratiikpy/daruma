"""The keeper's loop: read the chain, run the duties, mint the keeper's own approvals, hand them to the keeper's
engine in the gateway, and record every action, its final state and every alert in the keeper's own ledger.

The keeper's approvals are signed with the keeper's approval key, never the risk kernel's, and the gateway's keeper
engine accepts only the keeper's calls (``gateway/src/engine/calls.ts`` ``KEEPER_KINDS``). Every pool the vault lists
gets its own reference: on mainnet from the venues fused for that pool's asset (HSK, ETH or BTC against USDT, the asset
identified on chain by ``reference/assets.py``), recorded as a ``reference`` entry; on testnet from that pool's own
average.

The keeper is the liveness guard (PRD V11), so it must not stop: each duty runs on its own, a failure in one (the
price sources, the gateway, the node) is recorded as an alert and never skips another, and ``run`` survives every
error. An action already in flight is never submitted again until the engine has settled it, and its approval's
deadline is bucketed, so the same terms within a window carry the same approval id and the gateway returns the same
intent.
"""

from __future__ import annotations

import contextlib
import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Protocol

from daruma_core.chain.reader import Block, KeeperFacts, KeeperPool, Rpc, read_balances, read_keeper_facts
from daruma_core.costs import fee_ceiling_wei
from daruma_core.hashing import content_hash
from daruma_core.keeper.duties import (
    Action,
    Alert,
    Balance,
    KeeperState,
    Target,
    day_duty,
    reconcile_duty,
    reference_duty,
    settlement_duty,
    stop_duty,
    watch,
)
from daruma_core.kernel.approval import Approval, Signer, approve
from daruma_core.ledger.bridge import GatewayEvent
from daruma_core.ledger.chain import Ledger
from daruma_core.ledger.recorder import Recorder
from daruma_core.reference import snapshot, testnet, venues
from daruma_core.reference.assets import WorldPool, world_pool
from daruma_core.reference.fuse import fuse

DEADLINE_BUCKET_S = 600
ALERT_REPEAT_S = 1_800
"""An alert still in force is recorded again after this long, so the record shows it lasted."""
TERMINAL = frozenset({"FINAL", "FINAL_REVERTED", "REJECTED", "EXPIRED_UNSENT", "CANCELLED", "CONFLICT"})
LANDED = frozenset({"INCLUDED", "SAFE"})
"""Included in a block, not yet final (about 23 minutes on HSK Chain): the call has been made, so the same call asked
for again is a new call, never the old one carried."""


class GatewayError(RuntimeError):
    """The gateway refused or could not be reached. ``retryable`` is the gateway's own word on whether the same call
    will succeed later (a restarted gateway waiting out its predecessor's key lease answers 503 with it set), and a
    429 or 503 counts as retryable when the body cannot be read."""

    def __init__(self, message: str, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


def _retryable(status: int, body: bytes) -> bool:
    try:
        said = json.loads(body).get("error", {}).get("retryable")
    except (ValueError, AttributeError):
        said = None
    return bool(said) if isinstance(said, bool) else status in (429, 503)


class Submitter(Protocol):
    def submit(self, approval: Approval) -> dict[str, Any]: ...

    def state(self, intent_id: str) -> str: ...


@dataclass
class GatewayClient:
    """The gateway's keeper routes: ``POST /v1/keeper/intents`` (idempotent by approval id) and the intent's state."""

    url: str
    token: str
    timeout_s: float = 20.0
    prefix: str = "/v1/keeper"
    """``/v1/keeper`` for the keeper's engine, ``/v1`` for the agent's."""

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
            said = error.read()
            raise GatewayError(
                f"HTTP {error.code}: {said[:300].decode('utf-8', 'replace')}", _retryable(error.code, said)
            ) from error
        except OSError as error:
            # not reached at all (a gateway restarting refuses connections): the same call can pass later
            raise GatewayError(str(error), retryable=True) from error
        except ValueError as error:
            raise GatewayError(str(error)) from error
        if not isinstance(answer, dict):
            raise GatewayError("the gateway's answer is not an object")
        return answer

    def submit(self, approval: Approval) -> dict[str, Any]:
        return self._call("POST", f"{self.prefix}/intents", approval.request(), approval.approval_id)

    def intent(self, intent_id: str) -> dict[str, Any]:
        """The intent as the engine's journal holds it, with its attempts and transitions."""
        return self._call("GET", f"{self.prefix}/intents/{intent_id}", None)

    def state(self, intent_id: str) -> str:
        return str(self.intent(intent_id).get("intent", {}).get("state", ""))

    def tx_hash(self, intent_id: str) -> str | None:
        """The hash of the attempt that was included, once one was."""
        answer = self.intent(intent_id)
        included = answer.get("intent", {}).get("included_attempt_id")
        for a in answer.get("attempts", []):
            if a.get("attempt_id") == included:
                return str(a["tx_hash"])
        return None

    def events(self, after: int, idle_s: float = 3.0) -> list[GatewayEvent]:
        """The engine's events after sequence ``after``, read from its stream until it has nothing more for
        ``idle_s`` seconds (the stream never closes by itself)."""
        headers = {"authorization": f"Bearer {self.token}", "accept": "text/event-stream",
                   "user-agent": "daruma-core/0.1"}  # fmt: skip
        req = urllib.request.Request(f"{self.url}{self.prefix}/events?after={after}", headers=headers)
        out: list[GatewayEvent] = []
        current: dict[str, str] = {}
        try:
            with urllib.request.urlopen(req, timeout=idle_s) as res:
                for raw in res:
                    line = raw.decode("utf-8").rstrip("\r\n")
                    if line == "":
                        if "id" in current:
                            out.append(GatewayEvent(int(current["id"]), current.get("event", ""),
                                                    current.get("data", "")))  # fmt: skip
                        current = {}
                    elif ":" in line:
                        field_name, _, value = line.partition(":")
                        current[field_name] = value.lstrip(" ")
        except (TimeoutError, OSError) as error:
            if not out and "timed out" not in str(error):
                raise GatewayError(f"the event stream could not be read: {error}") from error
        return out


APRO_REREAD_S = 600
"""APRO's rounds change at most a few times a day: read once in ten minutes per asset, judged at every pass."""


@dataclass
class WorldTargets:
    """The tick each pool's reference should follow: the venues fused for its asset on mainnet (recorded), the pool's
    own average on testnet. What never changes for a listed pool (its tokens, their order and decimals) is read once,
    and APRO's round once in ``APRO_REREAD_S`` per asset, so a pass makes few calls to a rate-limited node."""

    pools: dict[str, WorldPool] = field(default_factory=dict)
    apro: dict[str, tuple[int, snapshot.Apro]] = field(default_factory=dict)

    def __call__(self, rpc: Rpc, recorder: Recorder, block: Block, now_ms: int, chain_id: int, pool: KeeperPool,
                 quote: str) -> Target:  # fmt: skip
        return self.tick_for(rpc, recorder, block, now_ms, chain_id, pool.pool, pool.asset, quote)

    def tick_for(self, rpc: Rpc, recorder: Recorder, block: Block, now_ms: int, chain_id: int, pool: str, asset: str,
                 quote: str) -> Target:  # fmt: skip
        """The target for one pool by its address and asset: what the keeper follows, and what a fill is marked
        against (E3a)."""
        if chain_id == testnet.TESTNET_CHAIN_ID:
            t = testnet.testnet_reference(rpc, pool, block)
            return Target(t.tick, "testnet" if t.tick is not None else "down", f"{t.label}: {t.why}")
        key = f"{pool.lower()}:{asset.lower()}:{quote.lower()}"
        wp = self.pools.get(key)
        if wp is None:
            wp = world_pool(rpc, pool, asset, quote, block)
            if wp.asset is not None and wp.form is not None:  # only an identified pool is kept: a failed read retries
                self.pools[key] = wp
        if wp.asset is None or wp.form is None:
            return Target(None, "down", wp.why)
        books, failed = venues.read_all(asset=wp.asset)
        ref = fuse(books, now_ms, Decimal(20), "BUY")
        apro = self._apro(rpc, block, now_ms // 1000, ref.mid, wp.asset)
        tokens = {"pool": pool, "asset": asset, "quote": quote}
        snap, ref, h = snapshot.take(books, failed, apro, now_ms, Decimal(20), "BUY", wp.form, asset=wp.asset,
                                     tokens=tokens)  # fmt: skip
        recorder.reference(snap, h)
        tick = snap["result"]["tick"]
        return Target(None if tick is None else int(tick), ref.state.value, f"{wp.asset}: {ref.why}")

    def _apro(self, rpc: Rpc, block: Block, now_s: int, mid: Decimal | None, asset: str) -> snapshot.Apro:
        held = self.apro.get(asset)
        if held is not None and now_s - held[0] < APRO_REREAD_S and held[1].price is not None:
            return snapshot.judge_apro(held[1].price, held[1].updated_at, now_s, mid)
        a = snapshot.read_apro(rpc, block, now_s, mid, asset)
        if a.price is not None:
            self.apro[asset] = (now_s, a)
        return a


def world_target(rpc: Rpc, recorder: Recorder, block: Block, now_ms: int, chain_id: int, pool: KeeperPool,
                 quote: str) -> Target:  # fmt: skip
    """One pool's target with nothing kept between calls."""
    return WorldTargets()(rpc, recorder, block, now_ms, chain_id, pool, quote)


@dataclass
class Keeper:
    rpc: Rpc
    gateway: Submitter
    ledger: Ledger
    signer: Signer
    approval_key: bytes
    vault: str
    pass_every_s: int = 30
    target_for: Callable[[Rpc, Recorder, Block, int, int, KeeperPool, str], Target] = field(
        default_factory=WorldTargets
    )
    state: KeeperState = field(default_factory=KeeperState)
    last_pass: int = 0
    in_flight: dict[str, str] = field(default_factory=dict)
    """Terms key to the intent the engine is carrying for it, until it is included."""
    landed: dict[str, str] = field(default_factory=dict)
    """Terms key to an intent included and not yet final, followed to its final state for the record."""
    alerts_seen: dict[str, int] = field(default_factory=dict)
    base_fees: dict[str, int] = field(default_factory=dict)
    """The base fee of each block a pass read at, so the actions of one pass size their fee ceilings from one read."""

    def _ceiling(self, kind: str, block: str) -> int:
        """The fee ceiling for an approval of ``kind`` at ``block``'s base fee (F12)."""
        if block not in self.base_fees:
            head = self.rpc.request("eth_getBlockByHash", [block, False])
            self.base_fees = {block: int(head.get("baseFeePerGas") or "0x0", 16)}
        return fee_ceiling_wei(kind, self.base_fees[block])

    def _alert(self, al: Alert, block: str) -> None:
        # the same alert about the same thing with new numbers is the same alert still in force: its key is its kind,
        # its subject and its wording with the numbers and addresses taken out
        wording = re.sub(r"[-+]?[0-9]+", "#", re.sub(r"0x[0-9a-fA-F]+", "@", al.reason))
        key = f"{al.kind}|{al.subject.lower()}|{wording}"
        if al.at - self.alerts_seen.get(key, -ALERT_REPEAT_S) >= ALERT_REPEAT_S:
            self.ledger.append("keeper", {"alert": al.kind, "reason": al.reason, "at": al.at, "block": block})
            self.alerts_seen[key] = al.at

    def _settle_in_flight(self, block: str, now: int) -> None:
        for key, intent in [*self.in_flight.items(), *self.landed.items()]:
            try:
                state = self.gateway.state(intent)
            except GatewayError as error:
                self._alert(Alert("gateway", f"the state of intent {intent} could not be read: {error}", now, intent),
                            block)  # fmt: skip
                continue
            if state in TERMINAL:
                self.ledger.append("keeper", {"final": state, "intentId": intent, "block": block})
                self.in_flight.pop(key, None)
                if self.landed.get(key) == intent:
                    del self.landed[key]
            elif state in LANDED and self.in_flight.get(key) == intent:
                # done as a call: the same terms asked for again (a reference refreshed at the same tick for a trade
                # about to read it) are a new write, not this one
                del self.in_flight[key]
                self.landed[key] = intent

    def _submit(self, a: Action, now: int, block: str) -> None:
        key = content_hash(a.terms)
        if key in self.in_flight:
            return  # the engine is carrying it: never a second transaction for the same call
        # the bucketed deadline makes a pass repeated after a restart the same approval, so the engine carries it
        # once; a call whose twin has already landed is a new one and needs a new approval (a later deadline)
        deadline = (now // DEADLINE_BUCKET_S + 2) * DEADLINE_BUCKET_S
        if key in self.landed:
            deadline = now + 2 * DEADLINE_BUCKET_S
        ceiling = self._ceiling(str(a.terms["kind"]), block)
        approval = approve(a.terms, self.signer, ceiling, deadline, self.approval_key,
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

    def pass_once(
        self, now_s: int | None = None, trade_due: frozenset[str] = frozenset()
    ) -> tuple[list[Action], list[Alert]]:
        """One pass at the latest block: every duty on its own, every call submitted once, everything recorded."""
        block = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        at: str = block["hash"]
        now = int(block["timestamp"], 16) if now_s is None else now_s
        self._settle_in_flight(at, now)
        facts: KeeperFacts = read_keeper_facts(self.rpc, self.vault, at)
        alerts: list[Alert] = [Alert("keeper", why, now, pool) for pool, why in facts.errors]
        settle, late = settlement_duty(facts.open_decisions, now, facts.oldest_open)
        alerts += late
        # a settlement reads the reference of its own decision's pool, so only that pool's feed is written for it
        settling = {d.pool.lower() for d in facts.open_decisions if any(a.terms.get("id") == d.id for a in settle)}
        ref_actions: list[Action] = []
        for pf in facts.pools:
            if not pf.listed and pf.pool.lower() not in settling:
                continue  # a delisted pool's reference is kept only for a decision settling now
            try:
                target = self.target_for(self.rpc, Recorder(self.ledger), at, now * 1000, self.signer.chain_id, pf,
                                         facts.quote)  # fmt: skip
            except Exception as error:  # the price sources failing must not stop the stops, settlements or the day
                target = Target(None, "down", f"it could not be computed: {error}")
            acts, ref_alerts = reference_duty(pf.pool, pf.feed, target, now, settle_due=pf.pool.lower() in settling,
                                              trade_due=pf.pool.lower() in {p.lower() for p in trade_due})  # fmt: skip
            ref_actions += acts
            alerts += ref_alerts
            if not pf.listed:
                continue
            alerts += watch(
                agent_heartbeat=facts.agent_heartbeat, heartbeat_timeout=0, spot_tick=pf.spot_tick,
                ref_tick=pf.ref_tick, ref_fresh=pf.ref_fresh, max_ref_dev=facts.max_ref_dev,
                keeper_last_pass=now, pass_every_s=self.pass_every_s, now=now, pool=pf.pool,
            )  # fmt: skip
        stops, stop_alerts, self.state = stop_duty(facts.positions, self.state, now)
        alerts += stop_alerts
        # the reference first: a settlement this pass needs it written near its horizon
        actions = ref_actions + settle + day_duty(facts.vault_day, now) + stops
        alerts += watch(  # the agent and the keeper once a pass; the prices were watched per pool above
            agent_heartbeat=facts.agent_heartbeat, heartbeat_timeout=facts.heartbeat_timeout, spot_tick=0, ref_tick=0,
            ref_fresh=True, max_ref_dev=0, keeper_last_pass=self.last_pass, pass_every_s=self.pass_every_s, now=now,
        )  # fmt: skip
        for a in actions:
            self._submit(a, now, at)
        for al in alerts:
            self._alert(al, at)
        self.last_pass = now
        return actions, alerts

    def reconcile_once(self) -> tuple[list[Action], list[Alert], int]:
        """PRD P10 at one block: each booked token's balance against the vault's book; a difference is reconciled on
        chain at once. Returns the actions, the alerts and the block number checked."""
        block = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        at, number, now = str(block["hash"]), int(block["number"], 16), int(block["timestamp"], 16)
        self._settle_in_flight(at, now)
        balances = [Balance(t, a, b) for t, a, b in read_balances(self.rpc, self.vault, at)]
        actions, alerts = reconcile_duty(balances, now)
        for a in actions:
            self._submit(a, now, at)
        for al in alerts:
            self._alert(al, at)
        return actions, alerts, number

    def run(self, passes: int | None = None, poll_s: float = 1.0) -> None:
        """The balances at every new block (PRD P10), and a full pass every ``pass_every_s``; any failure is recorded
        and the loop goes on. ``passes`` counts full passes attempted, failed ones included."""
        n, last_block, next_pass = 0, -1, 0.0
        while passes is None or n < passes:
            if time.monotonic() >= next_pass:
                n += 1
                next_pass = time.monotonic() + self.pass_every_s
                self._guarded(self.pass_once)

            def check() -> None:
                nonlocal last_block
                head = int(self.rpc.request("eth_blockNumber", []), 16)
                if head != last_block:
                    _, _, last_block = self.reconcile_once()

            self._guarded(check)
            if passes is not None and n >= passes:
                break
            time.sleep(poll_s)

    def _guarded(self, step: Callable[[], object]) -> None:
        """Run one step; a failure is recorded and never stops the liveness guard."""
        try:
            step()
        except Exception as error:
            with contextlib.suppress(Exception):  # the record failing must not stop the guard either
                self.ledger.append("keeper", {"alert": "keeper", "reason": f"a pass failed: {error}",
                                              "at": int(time.time())})  # fmt: skip
