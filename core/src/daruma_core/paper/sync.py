"""The sync trader (PRD Q1; `research/harvest/paper-mode.md`): keeps the paper chain's market on mainnet's prices.

A fork of mainnet never updates by itself. After each sync, every tracked pool on the fork stands at mainnet's price:
a V3 pool by one swap through HSKSwap's own router with ``sqrtPriceLimitX96`` set to mainnet's price, a V2 pair by
the one swap whose size the venue's own math gives. This is what arbitrageurs do on mainnet, so it also trades away
the paper account's own impact over time, as the real market would. The trader is one labelled address that exists
only on the fork. Liquidity added or removed on mainnet is not copied; the difference is measured and reported.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

from eth_abi.abi import encode
from eth_hash.auto import keccak

from daruma_core.chain.reader import Block, ChainError, Rpc, call_view, selector
from daruma_core.chain.v2 import Pair, read_pair
from daruma_core.chain.v3 import read_pool

SYNC_TRADER = "0x5A7c0000000000000000000000000000000000Fa"
"""The sync trader's address on the paper chain: no key exists for it; the fork lets it act."""
ROUTER = {177: "0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3"}
"""HSKSwap's SwapRouter02 (research/hsk/HSK_FACTS.md)."""
FUNDS = 10**30
"""What the sync trader holds of each token on the fork: far beyond any pool, so a sync is never short."""
MAX_SLOT = 64
SEND_MAX_FEE = 10**14
"""100,000 gwei: above any base fee HSK Chain has had (mainnet sits at 500 gwei)."""
EXACT_IN_SINGLE = "(address,address,uint24,address,uint256,uint256,uint160)"
BPS = 10_000
SEARCH_STEPS = 256


class SyncError(RuntimeError):
    pass


@dataclass(frozen=True)
class Drift:
    """One pool after a sync: its price against mainnet's and its depth against mainnet's, in basis points."""

    pool: str
    kind: str
    price_bps: float
    liquidity_bps: float
    traded: bool

    def plain(self) -> dict[str, Any]:
        return {"pool": self.pool, "kind": self.kind, "priceBps": round(self.price_bps, 4),
                "liquidityBps": round(self.liquidity_bps, 2), "traded": self.traded}  # fmt: skip


# ---------------------------------------------------------------------------------------------- the fork's node


def send(fork: Rpc, sender: str, to: str, data: bytes, value: int = 0) -> dict[str, Any]:
    """Send from an account the fork lets act, and wait for its receipt; a reverted transaction is an error."""
    fork.request("anvil_impersonateAccount", [sender])
    # fees far above any base fee: the fork's base fee is moved to mainnet's every second, and a fee read a moment
    # before can fall under it; this account's funds exist only on the fork
    tx = fork.request("eth_sendTransaction", [{"from": sender, "to": to, "data": "0x" + data.hex(), "value": hex(value),
                                               "gas": hex(3_000_000), "maxFeePerGas": hex(SEND_MAX_FEE),
                                               "maxPriorityFeePerGas": "0x0"}])  # fmt: skip
    deadline = time.time() + 60
    while time.time() < deadline:
        receipt = fork.request("eth_getTransactionReceipt", [tx])
        if receipt is not None:
            if receipt["status"] != "0x1":
                raise SyncError(f"{to}: transaction {tx} reverted")
            return dict(receipt)
        time.sleep(0.25)
    raise SyncError(f"transaction {tx} was not mined within 60 s")


def _balance(rpc: Rpc, token: str, who: str, block: Block = "latest") -> int:
    (b,) = call_view(rpc, token, "balanceOf", ("address",), ("uint256",), (who,), block)
    return int(b)


def deal(fork: Rpc, token: str, who: str, amount: int) -> None:
    """Set ``who``'s balance of ``token`` on the fork by writing its balance slot, found by probing the usual
    ``mapping(address => uint256)`` layouts; the result is read back, so a wrong slot is never left written."""
    for slot in range(MAX_SLOT):
        for key in (
            keccak(encode(["address", "uint256"], [who, slot])),
            keccak(encode(["uint256", "address"], [slot, who])),
        ):
            at = "0x" + key.hex()
            before = fork.request("eth_getStorageAt", [token, at, "latest"])
            fork.request("anvil_setStorageAt", [token, at, "0x" + amount.to_bytes(32, "big").hex()])
            if _balance(fork, token, who) == amount:
                return
            fork.request("anvil_setStorageAt", [token, at, before])
    raise SyncError(f"no balance slot found for {token}")


def fund(fork: Rpc, tokens: list[str]) -> None:
    """The sync trader's gas and tokens, and its approval of the router for each token."""
    fork.request("anvil_setBalance", [SYNC_TRADER, hex(10**24)])
    chain = int(fork.request("eth_chainId", []), 16)
    for token in tokens:
        if _balance(fork, token, SYNC_TRADER) < FUNDS // 2:
            deal(fork, token, SYNC_TRADER, FUNDS)
        approve = selector("approve", ("address", "uint256")) + encode(
            ["address", "uint256"], [ROUTER[chain], 2**256 - 1]
        )
        send(fork, SYNC_TRADER, token, approve)


# ---------------------------------------------------------------------------------------------- V3


def _price_bps(a: int, b: int) -> float:
    """How far price ``a`` is from ``b`` in basis points, both as sqrt prices (so the price ratio is their square)."""
    return ((a * a) / (b * b) - 1.0) * BPS


def sync_v3(fork: Rpc, mainnet: Rpc, pool: str, mainnet_block: Block, chain_id: int) -> Drift:
    target = read_pool(mainnet, pool, mainnet_block, words_each_side=0)
    here = read_pool(fork, pool, "latest", words_each_side=0)
    traded = False
    if here.sqrt_price != target.sqrt_price:
        # the price of token0 in token1 must rise when the fork's sqrt price is below mainnet's: buy token0 with token1
        up = here.sqrt_price < target.sqrt_price
        token_in, token_out = (here.token1, here.token0) if up else (here.token0, here.token1)
        params = (token_in, token_out, here.fee, SYNC_TRADER, FUNDS // 4, 0, target.sqrt_price)
        data = selector("exactInputSingle", (EXACT_IN_SINGLE,)) + encode([EXACT_IN_SINGLE], [params])
        send(fork, SYNC_TRADER, ROUTER[chain_id], data)
        traded = True
        here = read_pool(fork, pool, "latest", words_each_side=0)
    return Drift(pool, "v3", _price_bps(here.sqrt_price, target.sqrt_price),
                 (here.liquidity / target.liquidity - 1.0) * BPS if target.liquidity else 0.0, traded)  # fmt: skip


# ---------------------------------------------------------------------------------------------- V2


def _ratio(p: Pair) -> float:
    return p.reserve1 / p.reserve0


def v2_size(fork_pair: Pair, target_pair: Pair) -> tuple[str, int]:
    """The token and the amount of it that brings the fork's reserves to mainnet's ratio, by the venue's own math:
    a binary search on the input, since the ratio after a swap is monotone in its size."""
    sell0 = _ratio(fork_pair) > _ratio(target_pair)  # token0 is dearer on the fork: selling it lowers r1/r0
    token_in = fork_pair.token0 if sell0 else fork_pair.token1
    r_in = fork_pair.reserve0 if sell0 else fork_pair.reserve1
    goal = _ratio(target_pair)

    def ratio_after(x: int) -> float:
        out = fork_pair.amount_out(x, token_in)
        r0, r1 = (fork_pair.reserve0 + x, fork_pair.reserve1 - out) if sell0 else (fork_pair.reserve0 - out,
                                                                                  fork_pair.reserve1 + x)  # fmt: skip
        return r1 / r0

    def short(x: int) -> bool:
        """``x`` does not yet bring the ratio to the goal."""
        return (ratio_after(x) > goal) == sell0

    # a pair far off mainnet (a thin one that a trade drained) can need many times its reserve: grow the bound first
    lo, hi = 0, max(1, r_in)
    while short(hi) and hi < 2**200:
        lo, hi = hi, hi * 2
    for _ in range(SEARCH_STEPS):
        if hi - lo <= 1:
            break
        mid = (lo + hi) // 2
        if short(mid):
            lo = mid
        else:
            hi = mid
    return token_in, lo


def sync_v2(fork: Rpc, mainnet: Rpc, venue: Any, pair: str, mainnet_block: Block) -> Drift:
    target = read_pair(mainnet, venue, pair, mainnet_block)
    here = read_pair(fork, venue, pair, "latest")
    traded = False
    token_in, x = v2_size(here, target)
    if x > 0:
        out = here.amount_out(x, token_in)
        transfer = selector("transfer", ("address", "uint256")) + encode(["address", "uint256"], [pair, x])
        send(fork, SYNC_TRADER, token_in, transfer)
        zero_out = token_in.lower() == here.token1.lower()
        swap = selector("swap", ("uint256", "uint256", "address", "bytes")) + encode(
            ["uint256", "uint256", "address", "bytes"],
            [out if zero_out else 0, 0 if zero_out else out, SYNC_TRADER, b""],
        )
        send(fork, SYNC_TRADER, pair, swap)
        traded = True
        here = read_pair(fork, venue, pair, "latest")
    depth = (here.reserve0 * here.reserve1) ** 0.5 / (target.reserve0 * target.reserve1) ** 0.5
    return Drift(pair, venue.kind, (_ratio(here) / _ratio(target) - 1.0) * BPS, (depth - 1.0) * BPS, traded)


# ---------------------------------------------------------------------------------------------- one sync


@dataclass(frozen=True)
class Tracked:
    v3: tuple[str, ...]
    v2: tuple[tuple[Any, str], ...]
    """(venue, pair address)."""


def base_fee(rpc: Rpc) -> int:
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    return int(head.get("baseFeePerGas", "0x0"), 16)


def hold_base_fee(fork: Rpc, fee: int) -> None:
    """Mainnet's base fee for the fork's next block. An empty block lowers the fork's by an eighth, and the agent
    prices gas from it, so it is set before every block: a paper trade pays mainnet's gas, not a decayed fork's."""
    fork.request("anvil_setNextBlockBaseFeePerGas", [hex(fee)])


def sync_once(fork: Rpc, mainnet: Rpc, tracked: Tracked, chain_id: int = 177) -> dict[str, Any]:
    """Every tracked pool to mainnet's price at mainnet's latest block; what each stands at afterwards."""
    block = int(mainnet.request("eth_blockNumber", []), 16)
    out: list[dict[str, Any]] = []
    errors: dict[str, str] = {}
    for pool in tracked.v3:
        try:
            out.append(sync_v3(fork, mainnet, pool, block, chain_id).plain())
        except (ChainError, SyncError, ValueError) as error:
            errors[pool] = f"{type(error).__name__}: {error}"
    for venue, pair in tracked.v2:
        try:
            out.append(sync_v2(fork, mainnet, venue, pair, block).plain())
        except (ChainError, SyncError, ValueError) as error:
            errors[pair] = f"{type(error).__name__}: {error}"
    view: dict[str, Any] = {"atMs": int(time.time() * 1000), "mainnetBlock": block,
                            "forkBlock": int(fork.request("eth_blockNumber", []), 16), "pools": out,
                            "baseFee": {"mainnet": base_fee(mainnet), "fork": base_fee(fork)}}  # fmt: skip
    if errors:
        view["errors"] = errors
    return view
