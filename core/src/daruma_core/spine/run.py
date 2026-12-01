"""One decision through the real path, step by step, each step's outcome in the record and in a state file so a run
that stops resumes where it stopped (PRD M1's closing condition).

1. ``reference``: the keeper writes the world reference (on testnet, the pool's own average, named as such).
2. ``heartbeat``: the agent tells the vault it is alive.
3. ``commit``: the token safety certificate, facts read at one block, the kernel's ruling, the trade it allows, a note
   whose claim follows the trade's direction, and the commitment sent through the agent's engine.
4. ``reveal``: in a later block, the note and its odds revealed.
5. ``swap``: a second ruling at the vault's own ``checkTrade``, the swap approved on it, sent and read back.
6. ``settle``: after the note's horizon, the keeper writes the reference and settles the decision in its window.
7. ``close``: the engines' events carried into the record, a period anchored in the book, the record verified.
"""

from __future__ import annotations

import json
import secrets
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from eth_abi.abi import decode
from eth_hash.auto import keccak

from daruma_core.chain.reader import Rpc, call_view, mean_tick, read_anchors, read_vault
from daruma_core.chain.safety import SafetyError, certificate
from daruma_core.chain.safety import fetch as fetch_safety
from daruma_core.chain.vault import Trade
from daruma_core.costs import fee_ceiling_wei
from daruma_core.keeper.runner import GatewayClient, GatewayError, Keeper
from daruma_core.kernel.approval import Approval, Signer, TradePlan, approve, approve_swap, derive_trade
from daruma_core.kernel.kernel import facts_hash, rule
from daruma_core.kernel.types import Facts, Policy, Proposal, SimulationStage
from daruma_core.ledger.anchors import anchor_terms, next_range
from daruma_core.ledger.bridge import Bridge
from daruma_core.ledger.chain import Ledger, verify_directory
from daruma_core.ledger.recorder import Recorder
from daruma_core.spine.facts import Proposer, build

NOTE = "(address,bool,int24,uint16,uint32,bool)"
COMMIT_WINDOW_S = 300
LEVEL_OFFSET_TICKS = 30
"""The claim's level sits this far from the pool's 300-second average on its hard side: inside the book's 10 to 50 tick
band even if the average drifts a little before the commit lands."""
DONE = frozenset({"INCLUDED", "SAFE", "FINAL"})
FAILED = frozenset({"INCLUDED_REVERTED", "FINAL_REVERTED", "REJECTED", "EXPIRED_UNSENT", "CANCELLED", "CONFLICT"})
WAIT_S = 900
# a refusal the gateway says will pass is tried again after this long: past a restarted gateway's 15 s key lease
RETRY_S = 16
SETTLED = "Settled(uint256,bool,int24,bool,int24,bool,bool,uint32,address)"


class SpineError(RuntimeError):
    pass


@dataclass
class Plan:
    """What the operator asks for, recorded with the decision: a trade and the claim that justifies it."""

    pool: str
    amount_in: int | None
    """What the buy may spend at most, in quote units; None asks for the owner's per-trade limit as the vault holds it
    at the decision (the kernel narrows it from there: the cold start, the leash, losses, gas)."""
    prob_bps: int
    edge_bps: int
    horizon_s: int
    text: str
    proposer: Proposer


@dataclass
class State:
    step: str = "reference"
    decision_id: int | None = None
    note: dict[str, Any] | None = None
    salt: str | None = None
    plan_trade: dict[str, Any] | None = None
    ruling_id: str | None = None
    intents: dict[str, str] = field(default_factory=dict)
    swap_tx: str | None = None
    settle_tx: str | None = None


@dataclass
class Spine:
    rpc: Rpc
    chain_id: int
    vault: str
    book: str
    agent: str
    agent_gateway: GatewayClient
    keeper: Keeper
    keeper_gateway: GatewayClient
    ledger: Ledger
    approval_key: bytes
    plan: Plan
    state_path: Path
    book_block: int
    """The block the book was deployed at: anchors are read from there."""
    policy: Policy = field(default_factory=Policy)
    requested: int | None = field(default=None, init=False)
    """The amount this decision asks for, fixed when its facts are read (``Plan.amount_in`` or the mandate's limit)."""

    # ------------------------------------------------------------------------------------------------ the record
    def state(self) -> State:
        if self.state_path.exists():
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            return State(**raw)
        return State()

    def save(self, s: State) -> None:
        self.state_path.write_text(json.dumps(asdict(s), indent=2) + "\n", encoding="utf-8", newline="\n")

    @property
    def recorder(self) -> Recorder:
        return Recorder(self.ledger)

    def ceiling(self, kind: str) -> int:
        """The fee ceiling for an approval of ``kind``, sized at the chain's base fee now (F12), under the policy's
        cap."""
        head = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        base = int(head.get("baseFeePerGas") or "0x0", 16)
        return min(fee_ceiling_wei(kind, base), self.policy.fee_ceiling_wei)

    def signer(self) -> Signer:
        return Signer(chain_id=self.chain_id, vault=self.vault, agent=self.agent)

    def chain_now(self) -> int:
        return int(self.rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)

    def retry_later(self, error: GatewayError) -> Waiting:
        """A refusal the gateway says will pass (a restarted gateway waiting out its predecessor's key lease) is a
        wait, not a stop: the run is saved where it is and taken up again (MASTER-PLAN X10)."""
        if not error.retryable:
            raise SpineError(f"the gateway refused: {error}") from error
        return Waiting(self.chain_now() + RETRY_S)

    def wait(self, gw: GatewayClient, intent: str) -> str:
        """Until the engine has the intent included; the transaction's hash."""
        deadline = time.time() + WAIT_S
        while time.time() < deadline:
            try:
                state = gw.state(intent)
            except GatewayError as error:
                raise self.retry_later(error) from error
            if state in DONE:
                h = gw.tx_hash(intent)
                if h is None:
                    raise SpineError(f"intent {intent} is {state} with no included attempt")
                return h
            if state in FAILED:
                raise SpineError(
                    f"intent {intent} ended {state}: {gw.intent(intent).get('intent', {}).get('state_reason')}"
                )
            time.sleep(2)
        raise SpineError(f"intent {intent} was not included within {WAIT_S} s")

    def send(self, a: Approval, ruling_seq: int | None, label: str, s: State) -> str:
        """Record the approval, hand it to the agent's engine once, and wait for its transaction."""
        if label not in s.intents:
            if ruling_seq is not None:
                self.recorder.approval(a, ruling_seq)
            try:
                s.intents[label] = str(self.agent_gateway.submit(a)["intentId"])
            except GatewayError as error:
                raise self.retry_later(error) from error
            self.save(s)
        return self.wait(self.agent_gateway, s.intents[label])

    def verdict(self) -> dict[str, Any] | None:
        """The gateway's safety verdict for the pool's asset, or None when it cannot be had (the certificate then fails
        closed and says why). A first check forks the chain and can take minutes; later ones are cached."""
        try:
            return fetch_safety(self.agent_gateway.url, self.agent_gateway.token, self.plan.pool)
        except SafetyError:
            return None

    def facts(self, stage: SimulationStage, trade: Trade | None = None) -> Facts:
        # the verdict first, the block after: a verdict is judged at a block no older than the one it was made at
        verdict = self.verdict()
        head = self.rpc.request("eth_getBlockByNumber", ["latest", False])
        vf, cfg, _b, _r = read_vault(self.rpc, self.vault, self.plan.pool, self.chain_id, head["hash"])
        # the request, fixed once per ruling: at the swap, exactly the trade committed to; before it, the plan's amount
        # or the owner's per-trade limit read from the vault in this same block
        if trade is not None:
            self.requested = trade.amount_in
        elif self.plan.amount_in is not None:
            self.requested = self.plan.amount_in
        else:
            self.requested = vf.mandate.max_trade_quote
        cert = certificate(self.agent_gateway.url, self.agent_gateway.token, self.rpc, self.recorder, asset=cfg.asset,
                           pool=self.plan.pool, quote=vf.quote_token, chain_id=self.chain_id, block=head["hash"],
                           block_number=int(head["number"], 16), verdict=verdict)  # fmt: skip
        halted = None
        try:
            halted = self.agent_gateway._call("GET", "/v1/intents", None).get("halted")
        except Exception as error:  # the engine unreachable is itself a reason not to trade
            halted = f"the agent's engine could not be read: {error}"
        return build(self.rpc, vault=self.vault, pool=self.plan.pool, chain_id=self.chain_id, proposal=self.proposal(),
                     stage=stage, certified=cert.certified, engine_halted=halted, ledger=self.ledger,
                     proposer=self.plan.proposer, agent=self.agent, trade=trade, policy=self.policy)  # fmt: skip

    def proposal(self) -> Proposal:
        if self.requested is None:
            raise SpineError("the request is read with the facts; ask for the facts first")
        return Proposal(self.plan.pool, True, self.requested, self.plan.prob_bps, self.plan.edge_bps, False,
                        self.plan.text)  # fmt: skip

    def ruled(self, f: Facts) -> tuple[Any, int]:
        snap = self.recorder.snapshot(f, facts_hash(f))
        r = rule(self.proposal(), f)
        entry = self.recorder.ruling(r, snap.seq)
        return r, entry.seq

    # ------------------------------------------------------------------------------------------------ the steps
    def fresh_reference(self) -> None:
        """The keeper writes the pool's reference now and it is included: the kernel takes a world price only seconds
        old, so a trade reads one written for it. The safety verdict is had first, so a slow first check cannot age the
        reference before the ruling reads it."""
        self.verdict()
        self.keeper.pass_once(trade_due=frozenset({self.plan.pool}))
        for intent in list(self.keeper.in_flight.values()):
            self.wait(self.keeper_gateway, intent)

    def step_reference(self, s: State) -> None:
        self.fresh_reference()
        s.step = "heartbeat"

    def step_heartbeat(self, s: State) -> None:
        a = approve({"kind": "heartbeat"}, self.signer(), self.ceiling("heartbeat"), int(time.time()) + 600,
                    self.approval_key, "spine:heartbeat:" + secrets.token_hex(8))  # fmt: skip
        self.send(a, None, "heartbeat", s)
        s.step = "commit"

    def step_commit(self, s: State) -> None:
        self.fresh_reference()
        f = self.facts(SimulationStage.QUOTE)
        r, ruling_seq = self.ruled(f)
        if not r.approved:
            raise SpineError(f"the kernel refused the trade at gate {r.binding_gate}: {r.binding_reason}")
        trade = derive_trade(r, f)
        head = f.block_hash
        level = mean_tick(self.rpc, self.plan.pool, COMMIT_WINDOW_S, head)
        if level is None:
            raise SpineError("the pool has no five-minute average to set the claim's level from")
        # a buy claims the asset's price rises: the tick rises with it when the asset is token0, and falls otherwise
        above = f.pool.config.asset_is_token0
        note = {"pool": self.plan.pool, "above": above,
                "levelTick": level + LEVEL_OFFSET_TICKS if above else level - LEVEL_OFFSET_TICKS,
                "probBps": self.plan.prob_bps, "horizon": self.plan.horizon_s, "trade": True}  # fmt: skip
        salt = "0x" + secrets.token_hex(32)
        args = ((note["pool"], note["above"], note["levelTick"], note["probBps"], note["horizon"], note["trade"]),
                bytes.fromhex(salt[2:]), self.plan.text)  # fmt: skip
        (commit_hash,) = call_view(self.rpc, self.book, "commitmentOf", (NOTE, "bytes32", "string"), ("bytes32",), args,
                                   head)  # fmt: skip
        (count,) = call_view(self.rpc, self.book, "count", (), ("uint256",), (), head)
        terms = {"kind": "commit", "commitHash": "0x" + bytes(commit_hash).hex(), "executionHash": trade.execution_hash}
        a = approve(terms, self.signer(), self.ceiling(terms["kind"]), int(time.time()) + 600, self.approval_key,
                    r.ruling_id)  # fmt: skip
        tx = self.send(a, ruling_seq, "commit", s)
        decision_id = self._committed_id(tx, int(count))
        self.recorder.decision(decision_id=decision_id, note=note, salt=salt, text=self.plan.text,
                               commit_hash=terms["commitHash"], execution_hash=trade.execution_hash,
                               ruling_seq=ruling_seq, ruling_id=r.ruling_id)  # fmt: skip
        s.decision_id, s.note, s.salt, s.ruling_id = decision_id, note, salt, r.ruling_id
        s.plan_trade = {"pool": trade.pool, "buy": trade.buy, "amountIn": trade.amount_in, "minOut": trade.min_out,
                        "deadline": trade.deadline, "executionHash": trade.execution_hash}  # fmt: skip
        s.step = "reveal"

    def _committed_id(self, tx: str, expected: int) -> int:
        receipt = self.rpc.request("eth_getTransactionReceipt", [tx])
        topic = "0x" + keccak(b"Committed(uint256,bytes32,bytes32,uint64)").hex()
        for log in receipt["logs"]:
            if str(log["address"]).lower() == self.book.lower() and log["topics"][0] == topic:
                got = int(log["topics"][1], 16)
                if got != expected:
                    raise SpineError(f"the book gave decision {got}, not {expected}")
                return got
        raise SpineError(f"the commit {tx} emitted no Committed event")

    def step_reveal(self, s: State) -> None:
        assert s.note is not None and s.salt is not None and s.decision_id is not None
        terms = {"kind": "reveal", "id": s.decision_id, "note": s.note, "salt": s.salt, "text": self.plan.text}
        a = approve(terms, self.signer(), self.ceiling("reveal"), int(time.time()) + 600, self.approval_key,
                    s.ruling_id or "")  # fmt: skip
        self.send(a, None, "reveal", s)
        s.step = "swap"

    def step_swap(self, s: State) -> None:
        assert s.plan_trade is not None and s.decision_id is not None
        p = s.plan_trade
        trade = Trade(p["pool"], p["buy"], p["amountIn"], p["minOut"], p["deadline"], s.decision_id)
        self.fresh_reference()
        f = self.facts(SimulationStage.VAULT, trade)
        r, ruling_seq = self.ruled(f)
        if r.approved_amount_in == 0 and f.now > int(p["deadline"]):
            # the committed trade can no longer execute: its terms, the deadline among them, are fixed by the
            # commitment. The ruling just recorded holds the vault's refusal; the decision goes on to settle at its
            # horizon as committed, so the record and the book close it rather than retrying a swap that cannot
            # be (B8 on testnet, 2026-12-01: the reveal landed after the deadline on a throttled RPC)
            s.step = "settle"
            return
        plan = TradePlan(p["pool"], p["buy"], p["amountIn"], p["minOut"], p["deadline"], p["executionHash"],
                         s.ruling_id or "")  # fmt: skip
        a = approve_swap(plan, s.decision_id, r, f, self.approval_key)
        s.swap_tx = self.send(a, ruling_seq, "swap", s)
        s.step = "settle"

    def step_settle(self, s: State) -> None:
        assert s.decision_id is not None and s.note is not None
        (d,) = call_view(self.rpc, self.book, "decision", ("uint256",), (DECISION,), (s.decision_id,), "latest")
        ends = int(d[3]) + int(s.note["horizon"])
        now = int(self.rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
        if now < ends:
            raise Waiting(ends)
        self.keeper.pass_once()
        for intent in list(self.keeper.in_flight.values()):
            self.wait(self.keeper_gateway, intent)
        tx = self._settlement(s.decision_id)
        if tx is None:
            # the keeper's settlement did not go out this pass (its own refusal is retried on its next pass)
            raise Waiting(now + RETRY_S)
        s.settle_tx = tx
        s.step = "close"

    def _settlement(self, decision_id: int) -> str | None:
        topic = "0x" + keccak(SETTLED.encode()).hex()
        head = int(self.rpc.request("eth_blockNumber", []), 16)
        topics = [topic, "0x" + f"{decision_id:064x}"]
        query = {"address": self.book, "topics": topics, "fromBlock": hex(max(0, head - 4_000)), "toBlock": "latest"}
        logs = self.rpc.request("eth_getLogs", [query])
        if not logs:
            return None
        log = logs[-1]
        fields = decode(["bool", "int24", "bool", "int24", "bool", "bool", "uint32", "address"],
                        bytes.fromhex(log["data"][2:]))  # fmt: skip
        names = ["poolOutcome", "poolTick", "refOutcome", "refTick", "refFresh", "late", "squaredErrorBps2", "settler"]
        outcome = dict(zip(names, [f if not isinstance(f, bytes) else f.hex() for f in fields], strict=True))
        self.recorder.settlement(decision_id=decision_id, outcome=outcome, tx_hash=log["transactionHash"])
        return str(log["transactionHash"])

    def step_close(self, s: State) -> None:
        bridge = Bridge(self.ledger, self.chain_id)
        bridge.carry(self.agent_gateway.events(bridge.last_seq))
        head = int(self.rpc.request("eth_blockNumber", []), 16)
        anchored = read_anchors(self.rpc, self.book, self.book_block, head)
        rng = next_range([self.ledger.entry(i) for i in range(self.ledger.count())], anchored)
        if rng is not None:
            terms = anchor_terms(rng, [self.ledger.entry(i) for i in range(self.ledger.count())])
            a = approve(terms, self.signer(), self.ceiling(terms["kind"]), int(time.time()) + 600, self.approval_key,
                        "spine:anchor")  # fmt: skip
            self.send(a, None, "anchor", s)
        verdict = verify_directory(self.ledger.dir)
        if not verdict.ok:
            raise SpineError(f"the record does not verify: {verdict}")
        s.step = "done"

    def run(self) -> str:
        """Every step not done yet; the step the run ended on."""
        s = self.state()
        steps = {"reference": self.step_reference, "heartbeat": self.step_heartbeat, "commit": self.step_commit,
                 "reveal": self.step_reveal, "swap": self.step_swap, "settle": self.step_settle,
                 "close": self.step_close}  # fmt: skip
        while s.step in steps:
            try:
                steps[s.step](s)
            except Waiting as w:
                self.save(s)
                return f"waiting until {w.until}"
            self.save(s)
        return s.step


class Waiting(Exception):
    def __init__(self, until: int) -> None:
        super().__init__(until)
        self.until = until


DECISION = ("(bytes32,bytes32,uint64,uint64,uint8,bool,bool,bool,bool,bool,(address,bool,int24,uint16,uint32,bool),"
            "int24,int24,int24,uint32)")  # fmt: skip
