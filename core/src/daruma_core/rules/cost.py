"""What an owner's rule cost to carry out (PRD T9, MASTER-PLAN X6): the fills it took, valued two ways.

Against the reference: each fill against the vault's own reference price in the block before it (the price the vault
itself held the trade to, kept from the world on mainnet and from the pool's hour average on testnet), with the gas
every fill paid. Against one swap: the whole amount quoted as a single swap through the same pool in the block before
the first fill, with one fill's gas.

Every input is a chain read at a named block (the vault's ``RuleFilled`` logs, the feed's tick, the quoter, each
receipt), so anyone with the rule and an archive RPC gets the same figures (``python -m daruma_core.rules.cost``). The
arithmetic is integer, in the quote token's base units, with the vault's own tick pricing; the app's rule card runs
the same arithmetic (``app/src/lib/rules/cost.ts``) and the two are held equal by a shared fixture.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal, localcontext
from typing import Any

from eth_abi.abi import decode, encode
from eth_hash.auto import keccak

from daruma_core.arbitrage.run import gas_in_quote
from daruma_core.chain.pricing import value_at_tick
from daruma_core.chain.quote import QUOTER_V2
from daruma_core.chain.reader import LOG_PAGE_BLOCKS, Reverted, Rpc, call_view, selector

BPS = 10_000
RULE_FILLED_TOPIC = "0x" + keccak(b"RuleFilled(bytes32,uint256,uint256,uint256)").hex()
_QUOTE_ARGS = ("(address,address,uint256,uint24,uint160)",)


@dataclass(frozen=True)
class PlanFill:
    """One fill of the rule, with what it is judged against."""

    block: int
    tx: str
    amount_in: int
    amount_out: int
    ref_tick: int
    """The vault's reference tick for the pool in the block before the fill."""
    gas_quote: int
    """What the fill's transaction paid in gas (its data fee included), in quote units at that block."""


@dataclass(frozen=True)
class OneSwap:
    """The whole amount as one swap in the block before the first fill, or why the pool could not take it."""

    block: int
    amount_out: int | None
    why: str


@dataclass(frozen=True)
class PlanCost:
    buy: bool
    fills: tuple[PlanFill, ...]
    spent: int
    """What went in: quote units for a buy, asset units for a sell."""
    received: int
    gas_quote: int
    vs_reference: int
    """Quote units the plan cost beyond the reference price, gas included; negative when it did better."""
    vs_reference_bps: str
    one_swap: OneSwap
    vs_one_swap: int | None
    """Quote units the slices saved against one swap, gas included; negative when one swap would have done better.
    None when the pool could not take the whole amount at once."""
    vs_one_swap_bps: str | None

    def plain(self) -> dict[str, Any]:
        return {
            "side": "buy" if self.buy else "sell",
            "fills": [vars(f) for f in self.fills],
            "spent": str(self.spent),
            "received": str(self.received),
            "gasQuote": str(self.gas_quote),
            "vsReference": str(self.vs_reference),
            "vsReferenceBps": self.vs_reference_bps,
            "oneSwap": {
                "block": self.one_swap.block,
                "amountOut": None if self.one_swap.amount_out is None else str(self.one_swap.amount_out),
                "why": self.one_swap.why,
            },
            "vsOneSwap": None if self.vs_one_swap is None else str(self.vs_one_swap),
            "vsOneSwapBps": self.vs_one_swap_bps,
        }


def bps(part: int, whole: int) -> str:
    """``part`` in basis points of ``whole``, to two decimals, half to even."""
    if whole == 0:
        return "0.00"
    with localcontext() as ctx:
        ctx.prec = 60
        v = (Decimal(part) * BPS / Decimal(whole)).quantize(Decimal("0.01"), rounding=ROUND_HALF_EVEN)
        return "0.00" if v == 0 else str(v)  # never "-0.00"


def plan_cost(buy: bool, asset_is_token0: bool, fills: tuple[PlanFill, ...], one: OneSwap) -> PlanCost:
    """The figures from their inputs; pure, so the replay and the app agree to the unit."""
    if not fills:
        raise ValueError("a rule with no fills has no cost yet")
    spent = sum(f.amount_in for f in fills)
    received = sum(f.amount_out for f in fills)
    gas = sum(f.gas_quote for f in fills)
    if buy:  # quote in, asset out: the asset received, valued at the reference, against the quote paid
        ref_value = sum(value_at_tick(asset_is_token0, f.ref_tick, f.amount_out) for f in fills)
        vs_ref = spent - ref_value + gas
        notional = spent
    else:  # asset in, quote out: the asset given, valued at the reference, against the quote received
        ref_value = sum(value_at_tick(asset_is_token0, f.ref_tick, f.amount_in) for f in fills)
        vs_ref = ref_value - received + gas
        notional = ref_value
    vs_one: int | None = None
    if one.amount_out is not None:
        one_gas = gas // len(fills)  # one swap would pay one fill's gas, the fills' mean
        extra = received - one.amount_out  # what slicing got beyond one swap, in the output token
        extra_quote = (
            (value_at_tick(asset_is_token0, fills[0].ref_tick, abs(extra)) * (1 if extra >= 0 else -1))
            if buy
            else extra
        )
        vs_one = extra_quote - (gas - one_gas)
    return PlanCost(
        buy=buy, fills=fills, spent=spent, received=received, gas_quote=gas, vs_reference=vs_ref,
        vs_reference_bps=bps(vs_ref, notional), one_swap=one, vs_one_swap=vs_one,
        vs_one_swap_bps=None if vs_one is None else bps(vs_one, notional),
    )  # fmt: skip


# ------------------------------------------------------------------------------------------------ the chain reads


def rule_fills(rpc: Rpc, vault: str, rule_id: str, from_block: int, to_block: int) -> list[dict[str, Any]]:
    """The vault's ``RuleFilled`` logs for one rule, in order, read in pages the RPC accepts."""
    out: list[dict[str, Any]] = []
    start = from_block
    while start <= to_block:
        end = min(to_block, start + LOG_PAGE_BLOCKS - 1)
        logs = rpc.request("eth_getLogs", [{"address": vault, "topics": [RULE_FILLED_TOPIC, rule_id.lower()],
                                            "fromBlock": hex(start), "toBlock": hex(end)}])  # fmt: skip
        for log in logs:
            amount_in, amount_out, _filled = decode(["uint256", "uint256", "uint256"], bytes.fromhex(log["data"][2:]))
            out.append({"block": int(log["blockNumber"], 16), "logIndex": int(log["logIndex"], 16),
                        "tx": str(log["transactionHash"]).lower(), "amountIn": amount_in,
                        "amountOut": amount_out})  # fmt: skip
        start = end + 1
    return sorted(out, key=lambda x: (x["block"], x["logIndex"]))


def receipt_fee_wei(rpc: Rpc, tx: str) -> int:
    """What the transaction's sender paid: execution gas, and on an OP Stack chain the data fee."""
    r = rpc.request("eth_getTransactionReceipt", [tx])
    gas = int(r["gasUsed"], 16) * int(r.get("effectiveGasPrice") or r.get("gasPrice") or "0x0", 16)
    return gas + int(r.get("l1Fee") or "0x0", 16)


def one_swap_quote(rpc: Rpc, chain_id: int, token_in: str, token_out: str, fee: int, amount: int,
                   block: int) -> OneSwap:  # fmt: skip
    data = selector("quoteExactInputSingle", _QUOTE_ARGS) + encode(
        list(_QUOTE_ARGS), [(token_in, token_out, amount, fee, 0)]
    )
    try:
        res = rpc.request("eth_call", [{"to": QUOTER_V2[chain_id], "data": "0x" + data.hex()}, hex(block)])
    except Reverted as r:
        return OneSwap(block, None, f"the pool could not take the whole amount in one swap ({str(r.data)[:10]})")
    (out,) = decode(["uint256"], bytes.fromhex(str(res)[2:66]))
    return OneSwap(block, int(out), "quoted through the pool's quoter in the block before the first fill")


def read_plan_cost(rpc: Rpc, chain_id: int, vault: str, feed: str, rule: dict[str, Any], rule_id: str,
                   from_block: int) -> PlanCost:  # fmt: skip
    """The rule's cost from the chain: its fills, each one's reference and gas, and the one-swap quote."""
    head = int(rpc.request("eth_blockNumber", []), 16)
    logs = rule_fills(rpc, vault, rule_id, from_block, head)
    if not logs:
        raise ValueError(f"rule {rule_id} has no fills between blocks {from_block} and {head}")
    pool, buy = str(rule["pool"]), bool(rule["buy"])
    (asset,) = call_view(rpc, vault, "pools", ("address",), ("address",), (pool,), logs[0]["block"])
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), logs[0]["block"])
    (token0,) = call_view(rpc, pool, "token0", (), ("address",), (), logs[0]["block"])
    (fee,) = call_view(rpc, pool, "fee", (), ("uint24",), (), logs[0]["block"])
    asset_is_token0 = str(token0).lower() == str(asset).lower()
    fills = []
    for x in logs:
        before = x["block"] - 1
        (tick, _updated, _fresh) = call_view(rpc, feed, "read", ("address",), ("int24", "uint64", "bool"), (pool,),
                                             before)  # fmt: skip
        gas = gas_in_quote(rpc, chain_id, vault, str(quote), receipt_fee_wei(rpc, x["tx"]), x["block"])
        fills.append(PlanFill(x["block"], x["tx"], x["amountIn"], x["amountOut"], int(tick), gas))
    token_in, token_out = (str(quote), str(asset)) if buy else (str(asset), str(quote))
    total = sum(f.amount_in for f in fills)
    one = one_swap_quote(rpc, chain_id, token_in, token_out, int(fee), total, fills[0].block - 1)
    return plan_cost(buy, asset_is_token0, tuple(fills), one)


def main(argv: list[str] | None = None) -> int:
    """``python -m daruma_core.rules.cost --manifest deployments/133.json --record DIR --rule 0x…``: one rule's cost,
    from the signed rule in the record and the chain alone, as JSON."""
    import argparse
    import json
    from pathlib import Path

    from daruma_core.ledger.chain import read_record

    p = argparse.ArgumentParser(description=main.__doc__)
    p.add_argument("--manifest", required=True, type=Path)
    p.add_argument("--record", required=True, type=Path)
    p.add_argument("--rule", required=True, help="the rule's id (its EIP-712 digest)")
    p.add_argument("--rpc", default=None, help="an archive RPC; the chain's public one if omitted")
    a = p.parse_args(argv)
    m = json.loads(a.manifest.read_text(encoding="utf-8"))
    entries, problems = read_record(a.record)
    if problems:
        raise SystemExit(f"the record has unreadable lines: {problems[:3]}")
    want = a.rule.lower()
    signed = next((e.body for e in entries if e.kind == "rule" and str(e.body["ruleId"]).lower() == want), None)
    if signed is None:
        raise SystemExit(f"no rule {a.rule} in the record")
    rpc = Rpc(a.rpc or {133: "https://testnet.hsk.xyz", 177: "https://mainnet.hsk.xyz"}[int(m["chainId"])])
    start = min(int(t["block"]) for t in m["transactions"])
    cost = read_plan_cost(rpc, int(m["chainId"]), m["contracts"]["vault"], m["contracts"]["feed"], signed["rule"],
                          a.rule, start)  # fmt: skip
    print(json.dumps({"rule": a.rule, **cost.plain()}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
