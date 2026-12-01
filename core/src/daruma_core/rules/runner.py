"""Carrying out the owner's signed rules (PRD T4 and T9, HUMAN 14 option 1).

The owner signs a rule once in the app; the gateway keeps it only with the owner's signature over the vault's own
digest. Each agent cycle reads them back with the vault's count of each, and fills at most one: the first that is
live, due and priced inside the owner's limit. The vault decides everything that matters again on chain (the owner's
signature, the rule's total, per-fill cap, interval and expiry, the owner's price as the floor, and every gate a swap
passes but the decision), so this runner only chooses when and how much, and says why it waits.

A rule is the owner's wish, not the agent's forecast: no decision is committed for it and nothing of it is graded in
the agent's calibration. The record keeps the rule itself (kind ``rule``), once, before its first fill; the fill and
its intent states arrive through the bridge like any other.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from eth_abi.abi import decode, encode

from daruma_core.chain.errors import describe
from daruma_core.chain.quote import quote_exact_input
from daruma_core.chain.reader import Reverted, Rpc, block_param, selector
from daruma_core.kernel.approval import Approval, Signer, approve
from daruma_core.ledger.recorder import Recorder

RULE = "(address,bool,int24,uint256,uint256,uint32,uint64,uint256)"
PLAN = ("address", "address", "uint24", "int24", "uint160", "uint256", "uint256", "bytes32")
DEADLINE_S = 100
"""How long a fill's terms stand: inside the vault's 120 s and the engine's time to send."""
TRADE_TOO_LARGE = selector("TradeTooLarge", ("uint256", "uint256"))
"""The vault's per-trade cap, scaled by the agent's size tier: a fill is sized down to it, never refused for it."""


class Gateway(Protocol):
    def _call(self, method: str, path: str, body: dict[str, Any] | None, key: str | None = None) -> dict[str, Any]: ...


@dataclass(frozen=True)
class Outcome:
    rule_id: str | None
    sent: bool
    why: str
    terms: dict[str, Any] | None = None


def rule_tuple(r: dict[str, Any]) -> tuple[Any, ...]:
    return (r["pool"], bool(r["buy"]), int(r["limitTick"]), int(r["total"]), int(r["maxPerFill"]),
            int(r["minInterval"]), int(r["expiry"]), int(r["salt"]))  # fmt: skip


def terms_rule(r: dict[str, Any]) -> dict[str, Any]:
    """The rule as the approval's terms carry it: the gateway's schema, integers as numbers (the approval's request
    form writes the wide ones as decimal strings)."""
    return {"pool": r["pool"], "buy": bool(r["buy"]), "limitTick": int(r["limitTick"]), "total": int(r["total"]),
            "maxPerFill": int(r["maxPerFill"]), "minInterval": int(r["minInterval"]), "expiry": int(r["expiry"]),
            "salt": int(r["salt"])}  # fmt: skip


def plan_fill(rpc: Rpc, vault: str, agent: str, rule: dict[str, Any], amount_in: int, deadline: int,
              block: str) -> tuple[int, int]:  # fmt: skip
    """The vault's own plan for one fill, asked as the agent at ``block``: (amount, floor). A fill above the vault's
    per-trade cap is sized down to the cap once; any other refusal is the vault's answer and raises."""
    for _ in range(2):
        data = selector("checkRuleFill", (RULE, "uint256", "uint256", "uint64")) + encode(
            [RULE, "uint256", "uint256", "uint64"], [rule_tuple(rule), amount_in, 0, deadline]
        )
        try:
            raw = rpc.request("eth_call", [{"from": agent, "to": vault, "data": "0x" + data.hex()}, block_param(block)])
        except Reverted as r:
            if r.data[:10].lower() == "0x" + TRADE_TOO_LARGE.hex():
                (_would, cap) = decode(["uint256", "uint256"], bytes.fromhex(r.data[10:]))
                if 0 < int(cap) < amount_in:
                    amount_in = int(cap)
                    continue
            raise
        plan = decode([f"({','.join(PLAN)})"], bytes.fromhex(str(raw)[2:]))[0]
        return amount_in, int(plan[6])
    raise RuntimeError("the vault refused the fill sized to its own cap")


SPLITS = 5
"""How many times a fill the pool cannot give at the owner's price is halved before the rule waits: down to 1/32."""


def _largest_fill(rpc: Rpc, chain_id: int, vault: str, agent: str, r: dict[str, Any], amount: int, deadline: int,
                  block: str) -> tuple[int, int] | str:  # fmt: skip
    """The largest of the amount and its halves (down to 1/32) the pool gives at or above the vault's floor for it,
    as (amount, floor); or why none does. A thin pool fills a limit order in pieces rather than not at all, and every
    piece keeps the owner's price, because each piece's floor is the vault's own plan for that size."""
    (quote_token,) = decode(["address"], rpc.call(vault, selector("QUOTE", ()), block))
    asset_token = _asset_of(rpc, vault, r["pool"], block)
    token_in, token_out = (quote_token, asset_token) if r["buy"] else (asset_token, quote_token)
    fee = int(decode(["uint24"], rpc.call(r["pool"], selector("fee", ()), block))[0])
    (spot_sqrt,) = decode(["uint160"], rpc.call(r["pool"], selector("slot0", ()), block)[:32])
    why = ""
    for _ in range(SPLITS + 1):
        if amount <= 0:
            break
        amount, floor = plan_fill(rpc, vault, agent, r, amount, deadline, block)
        # the pool's answer for that amount must reach the floor the owner's price sets, or the swap would revert
        q = quote_exact_input(rpc, chain_id, token_in, token_out, fee, amount, int(spot_sqrt), block)
        if q.ok and q.amount_out >= floor:
            return amount, floor
        if not why:
            why = f"the pool gives {q.amount_out} for {amount}, short of the owner's price ({floor})"
        amount //= 2
    return f"{why}, and so does every piece down to 1/{2**SPLITS}: waiting"


def recorded_rules(recorder: Recorder) -> dict[str, int]:
    """Each rule in the record, by id, with its entry: the authority every approval to fill it points at."""
    led = recorder.ledger
    return {str(led.body_of(i).get("ruleId", "")).lower(): i for i in range(led.count()) if led.kind_of(i) == "rule"}


def rules_once(rpc: Rpc, chain_id: int, vault: str, agent: str, recorder: Recorder, key: bytes, signer: Signer,
               ceiling_wei: int, gateway: Gateway, send: Any, now: int | None = None) -> list[Outcome]:  # fmt: skip
    """One pass over the owner's rules: every rule with why it waits, and at most one fill sent."""
    listing = gateway._call("GET", "/v1/rules", None)
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    block = str(head["hash"])
    t = int(head["timestamp"], 16) if now is None else now
    out: list[Outcome] = []
    sent = False
    for row in listing.get("rules", []):
        rid, r = str(row["ruleId"]).lower(), row["rule"]
        if row.get("cancelled"):
            out.append(Outcome(rid, False, "cancelled by the owner or the guardian"))
            continue
        if int(r["expiry"]) < t:
            out.append(Outcome(rid, False, "past its end date"))
            continue
        remaining = int(row["remaining"])
        if remaining <= 0:
            out.append(Outcome(rid, False, "filled to its total"))
            continue
        last = int(row["lastFill"])
        if last and t < last + int(r["minInterval"]):
            out.append(Outcome(rid, False, f"the next fill may go from {last + int(r['minInterval'])}"))
            continue
        if sent:
            out.append(Outcome(rid, False, "one fill per cycle: next cycle"))
            continue
        deadline = t + DEADLINE_S
        try:
            fill = _largest_fill(rpc, chain_id, vault, agent, r, min(int(r["maxPerFill"]), remaining), deadline, block)
        except Reverted as refused:
            out.append(Outcome(rid, False, f"the vault would refuse it now: {describe(refused.data)}"))
            continue
        if isinstance(fill, str):
            out.append(Outcome(rid, False, fill))
            continue
        amount, floor = fill
        rule_seq = recorded_rules(recorder).get(rid)
        if rule_seq is None:
            rule_seq = recorder.ledger.append("rule", {"ruleId": rid, "rule": terms_rule(r),
                                                       "signature": row["signature"], "text": row.get("text", ""),
                                                       "chainId": chain_id}).seq  # fmt: skip
        terms = {"kind": "ruleFill", "rule": terms_rule(r), "signature": str(row["signature"]).lower(),
                 "amountIn": amount, "minOut": floor, "deadline": deadline}  # fmt: skip
        # the approval names the rule as its authority, and is recorded before it is sent, as every approval is
        a: Approval = approve(terms, signer, ceiling_wei, deadline, key, rid)
        recorder.approval(a, rule_seq)
        tx = send(a)
        out.append(Outcome(rid, True, f"filled {amount} at a floor of {floor}: {tx}", terms))
        sent = True
    return out


def _asset_of(rpc: Rpc, vault: str, pool: str, block: str) -> str:
    """The vault's asset for ``pool``: its listing, as the vault keeps it."""
    cfg = rpc.call(vault, selector("pools", ("address",)) + encode(["address"], [pool]), block)
    return str(decode(["address"], cfg[:32])[0])
