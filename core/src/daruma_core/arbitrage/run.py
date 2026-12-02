"""One arbitrage pass (AR4): the best plan at the head, the facts the kernel rules on (with the executor's call
estimated from the agent at that block, which is its simulation), the ruling recorded, and, when approved, the call
approved with the kernel's key, sent through the agent's engine and read back from the chain's ``Arbitraged`` event.

A pass with no plan writes nothing: the record holds what the agent weighed, not every block it looked at. A plan that
is refused is recorded with its ruling, so the proof can show what the agent chose not to do and why.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

from eth_abi.abi import decode, encode
from eth_hash.auto import keccak

from daruma_core.arbitrage.plan import best_plan
from daruma_core.chain.reader import Block, ChainError, Reverted, Rpc, call_view, selector
from daruma_core.chain.v3 import read_pool
from daruma_core.keeper.runner import GatewayClient, GatewayError
from daruma_core.kernel.approval import approve_arb
from daruma_core.kernel.arb import ArbFacts, ArbPlan, ArbPolicy, ArbRuling, rule_arb
from daruma_core.ledger.recorder import Recorder

WHSK = {177: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1", 133: "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6"}
"""The wrapped native token, whose HSKSwap pool prices the gas in the quote token."""
MAX_IN_WHOLE = 10**6
"""The most quote an arbitrage may take on credit, in whole tokens: far above the venues' depth, so the size is the
venues' to set. Scaled by the quote token's own decimals (``max_in``): mainnet's USDT has 6 and testnet's 18, and a cap
written in base units for one (10**12) was a millionth of a token on the other (found running AR5, 2026-12-01)."""


def max_in(rpc: Rpc, quote: str, block: Block) -> int:
    """``MAX_IN_WHOLE`` in the quote token's base units, from its own ``decimals``."""
    (decimals,) = call_view(rpc, quote, "decimals", (), ("uint8",), (), block)
    return int(MAX_IN_WHOLE * 10 ** int(decimals))


DEADLINE_S = 60
ARB_GAS_UNITS = 300_000
"""The gas a frame's arbitrage is priced at when nothing is estimated: one ran at 232,912 on a mainnet fork
(``tests/test_arb_fork.py``, which holds it under this); a V3 leg costs more. The agent's own ruling never uses it: it
estimates the real call at its block."""
ARB_ARGS = ("address", "(uint8,address)", "address", "(uint8,address)", "address", "uint256", "uint256", "uint64")
ARBITRAGED = "0x" + keccak(b"Arbitraged(address,address,address,uint256,uint256,uint256)").hex()
DONE = frozenset({"INCLUDED", "SAFE", "FINAL"})
FAILED = frozenset({"INCLUDED_REVERTED", "FINAL_REVERTED", "REJECTED", "EXPIRED_UNSENT", "CANCELLED", "CONFLICT"})
WAIT_S = 300


@dataclass(frozen=True)
class Pass:
    """What one pass did."""

    block: int
    plan: ArbPlan | None
    ruling: ArbRuling | None = None
    intent_id: str | None = None
    tx_hash: str | None = None
    profit: int | None = None

    def summary(self) -> dict[str, Any]:
        if self.plan is None:
            return {"block": self.block, "plan": None}
        out: dict[str, Any] = {"block": self.block, "gross": self.plan.gross, "amountIn": self.plan.amount_in}
        if self.ruling is not None:
            out.update({"approved": self.ruling.approved, "why": self.ruling.binding, "net": self.ruling.net})
        if self.tx_hash is not None:
            out.update({"intentId": self.intent_id, "tx": self.tx_hash, "profit": self.profit})
        return out


def calldata(p: ArbPlan, deadline: int) -> bytes:
    values = (p.asset, (p.buy_kind, p.buy_pool), p.buy_factory, (p.sell_kind, p.sell_pool), p.sell_factory,
              p.amount_in, p.gross, deadline)  # fmt: skip
    return selector("arb", ARB_ARGS) + encode(list(ARB_ARGS), list(values))


def gas_in_quote(rpc: Rpc, chain_id: int, vault: str, quote: str, gas_wei: int, block: int) -> int:
    """``gas_wei`` of native HSK in quote units, at the vault's WHSK pool's price at ``block``."""
    (pool,) = call_view(rpc, vault, "poolOfAsset", ("address",), ("address",), (WHSK[chain_id],), block)
    if int(str(pool), 16) == 0:
        raise ValueError("the vault lists no WHSK pool, so gas, paid in HSK, cannot be valued in the quote token")
    return wei_in_quote(rpc, chain_id, str(pool), gas_wei, block, quote)


def wei_in_quote(rpc: Rpc, chain_id: int, whsk_pool: str, wei: int, block: Block, quote: str) -> int:
    """``wei`` of native HSK in the quote token, at a WHSK/quote pool's spot price at ``block``. The pool must pair
    exactly those two tokens (review L6). Its spot price can be pushed; a push only understates the gas, and the fee
    ceiling, set from the profit, bounds what that can cost."""
    p = read_pool(rpc, whsk_pool, block, words_each_side=0)
    if {p.token0.lower(), p.token1.lower()} != {WHSK[chain_id].lower(), quote.lower()}:
        raise ValueError(f"{whsk_pool} does not pair WHSK with the quote token")
    sq = p.sqrt_price * p.sqrt_price
    # rounded up: gas is a cost, and a cost rounded down to nothing would let the kernel call any profit worth it
    if p.token0.lower() == WHSK[chain_id].lower():
        return -(-(wei * sq) >> 192)
    return -(-(wei << 192) // sq)


GAS_HEADROOM_PCT = 125
"""The engine's gas limit is the estimate times this, in percent (``gateway/src/engine/fees.ts`` DEFAULT_FEES)."""
GAS_FLOOR = 60_000
BASE_FEE_HEADROOM_BLOCKS = 6
TIP_MIN_WEI, TIP_MAX_WEI = 1, 2_000_000_000
"""The engine's tip bounds (``gateway/src/reads/gas.ts`` FEE_POLICY)."""


def engine_fee_cap(rpc: Rpc, gas: int, block: int) -> int:
    """The most the engine may spend on its first send of a call estimated at ``gas`` (AR6): its gas limit times its
    first fee cap, read as the engine reads them (one ``eth_feeHistory`` of 10 blocks, the 50th-percentile tips'
    median, the next base fee grown by six full blocks). Must match ``initialFees`` and ``gasLimitFor``."""
    history = rpc.request("eth_feeHistory", [hex(10), hex(block), [50]])
    next_base = int(history["baseFeePerGas"][-1], 16)
    tips = sorted(int(r[0], 16) if r else 0 for r in history.get("reward") or [])
    tip = min(max(tips[len(tips) // 2] if tips else 0, TIP_MIN_WEI), TIP_MAX_WEI)
    cap = next_base
    for _ in range(BASE_FEE_HEADROOM_BLOCKS):
        cap = (cap * 9 + 7) // 8
    limit = max((gas * GAS_HEADROOM_PCT + 99) // 100, GAS_FLOOR)
    return limit * (cap + tip)


def build_facts(rpc: Rpc, chain_id: int, vault: str, executor: str, agent: str, plan: ArbPlan, block: int,
                now: int, last_revert_at: int = 0) -> ArbFacts:  # fmt: skip
    head = rpc.request("eth_getBlockByNumber", [hex(block), False])
    (paused,) = call_view(rpc, vault, "paused", (), ("bool",), (), block)
    (entries,) = call_view(rpc, vault, "entriesPaused", (), ("bool",), (), block)
    st = call_view(rpc, vault, "agentState", (), ("address", "uint64", "uint128", "uint128", "address", "uint64",
                                                  "uint128", "uint64"), (), block)  # fmt: skip
    raw = rpc.call(vault, selector("currentMandate", ()), block)
    _, mandate_expiry = decode(["uint64", "uint64"], raw[:64])
    (listed,) = call_view(rpc, vault, "poolOfAsset", ("address",), ("address",), (plan.asset,), block)
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), block)
    deadline = int(head["timestamp"], 16) + DEADLINE_S
    data = "0x" + calldata(plan, deadline).hex()
    try:
        gas = int(rpc.request("eth_estimateGas", [{"from": agent, "to": executor, "data": data}, hex(block)]), 16)
        simulated, note = True, f"the executor's call estimates at {gas} gas from the agent"
    except Reverted as r:
        gas, simulated, note = 0, False, f"the executor's call reverts at this block ({r.data[:10]})"
    except ChainError as error:
        gas, simulated, note = 0, False, f"the call could not be estimated: {error}"
    gas_price = int(rpc.request("eth_gasPrice", []), 16)
    fee_cap = engine_fee_cap(rpc, gas, block) if gas else 0
    gas_quote = 0
    if gas:
        try:
            gas_quote = gas_in_quote(rpc, chain_id, vault, str(quote), gas * gas_price, block)
        except ValueError as error:  # no priced gas is never free gas: gate 6 refuses it and the ruling says why
            note = f"{note}; the gas is not priced: {error}"
    return ArbFacts(
        chain_id=chain_id, vault=vault, executor=executor, agent=agent, block=block,
        block_time=int(head["timestamp"], 16), now=now, paused=bool(paused), entries_paused=bool(entries),
        agent_key=str(st[0]), agent_expiry=int(st[1]), mandate_expiry=int(mandate_expiry),
        asset_listed=str(listed).lower() != "0x0000000000000000000000000000000000000000",
        simulated=simulated, simulation_note=note, gas_units=gas, gas_price_wei=gas_price, gas_quote=gas_quote,
        last_revert_at=last_revert_at, plan=plan, fee_cap_wei=fee_cap,
    )  # fmt: skip


def once(
    rpc: Rpc,
    chain_id: int,
    vault: str,
    executor: str,
    agent: str,
    recorder: Recorder,
    approval_key: bytes,
    gateway: GatewayClient,
    policy: ArbPolicy | None = None,
    now: int | None = None,
) -> Pass:
    """One pass at the head. ``now`` is the wall clock's time unless given (a fork's clock can run ahead of it)."""
    block = int(rpc.request("eth_blockNumber", []), 16)
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), block)
    plan = best_plan(rpc, chain_id, vault, str(quote), block, gas_quote=0, max_in=max_in(rpc, str(quote), block))
    if plan is None:
        return Pass(block, None)
    at = int(time.time()) if now is None else now
    facts = build_facts(rpc, chain_id, vault, executor, agent, plan, block, at, recorder.last_arb_failure())
    ruling = rule_arb(facts, policy)
    facts_seq = recorder.arb_facts(facts).seq
    ruling_seq = recorder.arb_ruling(ruling, facts_seq).seq
    if not ruling.approved:
        return Pass(block, plan, ruling)
    deadline = facts.block_time + DEADLINE_S
    a = approve_arb(ruling, facts, deadline, approval_key)
    approval_seq = recorder.approval(a, ruling_seq).seq
    intent = str(gateway.submit(a)["intentId"])
    try:
        tx = _wait(gateway, intent)
    except ArbFailed as failed:
        # recorded before it is raised: the next ruling reads it and stands down for the cooldown
        recorder.arb_failed(intent_id=intent, state=failed.state, reason=str(failed), tx_hash=failed.tx_hash,
                            at=int(time.time()) if now is None else now, approval_seq=approval_seq)  # fmt: skip
        raise
    receipt = rpc.request("eth_getTransactionReceipt", [tx])
    log = next((lg for lg in receipt["logs"] if lg["address"].lower() == executor.lower()
                and lg["topics"][0].lower() == ARBITRAGED), None)  # fmt: skip
    if log is None:
        raise ChainError(f"transaction {tx} carries no Arbitraged event")
    amount_in, asset_amount, profit = decode(["uint256", "uint256", "uint256"], bytes.fromhex(log["data"][2:]))
    recorder.arb_result(intent_id=intent, tx_hash=tx, block_hash=receipt["blockHash"], amount_in=int(amount_in),
                        asset_amount=int(asset_amount), profit=int(profit), approval_seq=approval_seq)  # fmt: skip
    return Pass(block, plan, ruling, intent, tx, int(profit))


class ArbFailed(GatewayError):
    """An approved arbitrage the engine ended without completing it."""

    def __init__(self, message: str, state: str, tx_hash: str | None) -> None:
        super().__init__(message, retryable=False)
        self.state = state
        self.tx_hash = tx_hash


def _wait(gw: GatewayClient, intent: str) -> str:
    deadline = time.time() + WAIT_S
    while time.time() < deadline:
        state = gw.state(intent)
        if state in DONE:
            h = gw.tx_hash(intent)
            if h is None:
                raise GatewayError(f"intent {intent} is {state} with no included attempt", retryable=False)
            return h
        if state in FAILED:
            reason = gw.intent(intent).get("intent", {}).get("state_reason")
            raise ArbFailed(f"intent {intent} ended {state}: {reason}", state, gw.tx_hash(intent))
        time.sleep(1)
    # not seen included: it may still land, so it counts as a failure and starts the cooldown (review L5)
    raise ArbFailed(f"intent {intent} was not included within {WAIT_S} s", "UNCONFIRMED", gw.tx_hash(intent))
