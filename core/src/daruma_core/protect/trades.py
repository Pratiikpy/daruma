"""The vault's closed trades, rebuilt from the chain with the vault's own accounting: what the protections read.

A trade is closed, in part or in full, whenever the vault sells an asset: the agent's sell (``Traded`` with ``buy``
false), a stop anyone took (``StopOut``), or the owner's own exit (``OwnerExit``). Its profit is the quote received
less the cost the vault removes from the position, computed as ``VaultLedger._reducePosition`` does: in proportion to
the quantity sold, rounded down, or all of it when the position is emptied.

The cost a position carries is read from the vault at the block before, then that block's events for the asset are
applied in log order. A deposit of the asset logs no cost (the vault values it at the TWAP inside the call), so a
deposit inside a block that also closes is priced from the position the vault holds at the block's end.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import Any

from eth_abi.abi import decode
from eth_hash.auto import keccak

from daruma_core.chain.pricing import mul_div
from daruma_core.chain.reader import Rpc, call_view, view

LOG_PAGE_BLOCKS = 5_000
"""HSK Chain's RPC answers ``eth_getLogs`` over 5,000 blocks (research/hsk/HSK_FACTS.md)."""

EXIT_REASONS = ("none", "stop_loss", "trailing_stop_loss", "time", "take_profit", "dead_man", "halt")
"""``MandateVault.StopReason`` in order, named as freqtrade names its exit reasons where one matches."""
STOP_REASONS = frozenset({"stop_loss", "trailing_stop_loss"})
"""The exits freqtrade's StoplossGuard counts (it also counts liquidation, which a spot vault cannot have)."""


def _topic(sig: str) -> str:
    return "0x" + keccak(sig.encode("ascii")).hex()


TRADED = _topic("Traded(uint256,address,bool,uint256,uint256,int24,uint256,uint256)")
STOP_OUT = _topic("StopOut(address,uint8,address,uint256,uint256)")
OWNER_EXIT = _topic("OwnerExit(address,uint256,uint256)")
DEPOSITED = _topic("Deposited(address,uint256)")
WITHDRAWN = _topic("Withdrawn(address,uint256)")
TOPICS = [TRADED, STOP_OUT, OWNER_EXIT, DEPOSITED, WITHDRAWN]


@dataclass(frozen=True)
class ClosedTrade:
    asset: str
    closed_at: int
    """The block's timestamp, seconds."""
    block: int
    tx_hash: str
    qty: int
    cost: int
    """Quote units of cost the vault removed from the position."""
    proceeds: int
    exit_reason: str
    """``exit_signal`` (the agent's sell), ``owner_exit``, or the stop's reason (``EXIT_REASONS``)."""

    @property
    def profit_abs(self) -> int:
        return self.proceeds - self.cost

    @property
    def profit_ratio(self) -> float:
        """freqtrade's ``close_profit``: profit over the cost of what was sold."""
        return self.profit_abs / self.cost if self.cost else 0.0


@dataclass
class _Event:
    kind: str
    asset: str
    log_index: int
    tx_hash: str
    qty: int = 0
    quote: int = 0
    reason: str = ""


def _logs(rpc: Rpc, vault: str, from_block: int, to_block: int) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    start = from_block
    while start <= to_block:
        end = min(to_block, start + LOG_PAGE_BLOCKS - 1)
        out += rpc.request("eth_getLogs", [{"address": vault, "topics": [TOPICS], "fromBlock": hex(start),
                                            "toBlock": hex(end)}])  # fmt: skip
        start = end + 1
    return out


def _word_address(topic: str) -> str:
    return "0x" + topic[-40:]


def _parse(rpc: Rpc, vault: str, log: dict[str, Any], asset_of: dict[str, str]) -> _Event | None:
    t0 = log["topics"][0]
    data = bytes.fromhex(log["data"][2:])
    idx, tx = int(log["logIndex"], 16), str(log["transactionHash"])
    if t0 == TRADED:
        pool = _word_address(log["topics"][2])
        if pool not in asset_of:
            (cfg,) = view(rpc, vault, "pools", int(log["blockNumber"], 16), pool)
            asset_of[pool] = str(cfg[0]).lower()
        buy, amount_in, amount_out, _tick, _notional, _cost = decode(
            ["bool", "uint256", "uint256", "int24", "uint256", "uint256"], data
        )
        if buy:
            return _Event("buy", asset_of[pool], idx, tx, qty=int(amount_out), quote=int(amount_in))
        return _Event("close", asset_of[pool], idx, tx, qty=int(amount_in), quote=int(amount_out), reason="exit_signal")
    if t0 == STOP_OUT:
        code, _caller, amount_in, amount_out = decode(["uint8", "address", "uint256", "uint256"], data)
        why = EXIT_REASONS[int(code)] if int(code) < len(EXIT_REASONS) else f"stop_{int(code)}"
        return _Event("close", _word_address(log["topics"][1]), idx, tx, qty=int(amount_in), quote=int(amount_out),
                      reason=why)  # fmt: skip
    if t0 == OWNER_EXIT:
        amount_in, amount_out = decode(["uint256", "uint256"], data)
        return _Event("close", _word_address(log["topics"][1]), idx, tx, qty=int(amount_in), quote=int(amount_out),
                      reason="owner_exit")  # fmt: skip
    if t0 in (DEPOSITED, WITHDRAWN):
        (amount,) = decode(["uint256"], data)
        return _Event("deposit" if t0 == DEPOSITED else "withdraw", _word_address(log["topics"][1]), idx, tx,
                      qty=int(amount))  # fmt: skip
    return None


def _position(rpc: Rpc, vault: str, asset: str, block: int) -> tuple[int, int]:
    out = ("uint256", "uint256", "uint256", "uint64", "uint64")
    q, c, _peak, _opened, _reentry = call_view(rpc, vault, "positions", ("address",), out, (asset,), block)
    return int(q), int(c)


def _reduce(qty: int, cost: int, sold: int) -> tuple[int, int, int]:
    """``VaultLedger._reducePosition``: the cost removed, and the position left."""
    if sold >= qty:
        return cost, 0, 0
    removed = mul_div(cost, sold, qty)
    return removed, qty - sold, cost - removed


def closed_trades(rpc: Rpc, vault: str, quote: str, from_block: int, to_block: int) -> list[ClosedTrade]:
    """Every partial or full close of a position between two blocks, oldest first."""
    asset_of: dict[str, str] = {}
    by_block: dict[int, list[_Event]] = defaultdict(list)
    for log in _logs(rpc, vault, from_block, to_block):
        e = _parse(rpc, vault, log, asset_of)
        if e is not None and e.asset != quote.lower():
            by_block[int(log["blockNumber"], 16)].append(e)
    out: list[ClosedTrade] = []
    for block in sorted(by_block):
        events = sorted(by_block[block], key=lambda e: e.log_index)
        assets = {e.asset for e in events if e.kind == "close"}
        if not assets:
            continue
        stamp = int(rpc.request("eth_getBlockByNumber", [hex(block), False])["timestamp"], 16)
        for asset in sorted(assets):
            mine = [e for e in events if e.asset == asset]
            qty, cost = _position(rpc, vault, asset, block - 1)
            deposits = [e for e in mine if e.kind == "deposit"]
            deposit_cost = _deposit_costs(rpc, vault, asset, block, qty, cost, mine) if deposits else {}
            for e in mine:
                if e.kind == "buy":
                    qty, cost = qty + e.qty, cost + e.quote
                elif e.kind == "deposit":
                    qty, cost = qty + e.qty, cost + deposit_cost[e.log_index]
                elif e.kind == "withdraw":
                    _removed, qty, cost = _reduce(qty, cost, min(e.qty, qty))
                else:
                    removed, qty, cost = _reduce(qty, cost, e.qty)
                    out.append(ClosedTrade(asset, stamp, block, e.tx_hash, e.qty, removed, e.quote, e.reason))
    return out


def _deposit_costs(rpc: Rpc, vault: str, asset: str, block: int, qty: int, cost: int,
                   events: list[_Event]) -> dict[int, int]:  # fmt: skip
    """The cost the vault gave each deposit of ``asset`` in ``block``: whatever makes the replay end where the vault
    ended. With several deposits in one block, the total is shared in proportion to their amounts."""
    deposits = [e for e in events if e.kind == "deposit"]
    _end_qty, end_cost = _position(rpc, vault, asset, block)

    def replay(total: int) -> int:
        q, c = qty, cost
        share = {
            d.log_index: (mul_div(total, d.qty, sum(x.qty for x in deposits)) if deposits else 0) for d in deposits
        }
        for e in events:
            if e.kind == "buy":
                q, c = q + e.qty, c + e.quote
            elif e.kind == "deposit":
                q, c = q + e.qty, c + share[e.log_index]
            elif e.kind == "withdraw":
                _r, q, c = _reduce(q, c, min(e.qty, q))
            else:
                _r, q, c = _reduce(q, c, e.qty)
        return c

    # the end cost grows with the deposits' cost, so search it; it is exact when the replay can reach the end state
    lo, hi = 0, max(end_cost, 1) * 4 + 1
    while lo < hi:
        mid = (lo + hi) // 2
        if replay(mid) < end_cost:
            lo = mid + 1
        else:
            hi = mid
    total = lo
    return {d.log_index: mul_div(total, d.qty, sum(x.qty for x in deposits)) for d in deposits}
