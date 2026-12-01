"""The facts the kernel rules on, read from the chain at one block.

Every read names the block it is pinned to, so the vault, the pool and the reference are seen at the same instant, and
every call is an ``eth_call`` to the contract's own view: nothing is computed here that the chain can answer. The view
signatures are written out below; ``tests/test_reader.py`` checks each against the compiled ABI in
``contracts/out``, so a change to a contract that is not followed here fails a test, not a trade.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from itertools import count
from typing import Any

from eth_abi.abi import decode, encode
from eth_abi.exceptions import DecodingError
from eth_hash.auto import keccak

from daruma_core.chain.pricing import PositionView, StopReason
from daruma_core.chain.vault import Mandate, PoolConfig, Trade
from daruma_core.keeper.duties import FeedState, OpenDecision, Position
from daruma_core.kernel.types import PoolFacts, Simulation, SimulationStage, VaultFacts
from daruma_core.ledger.anchors import Anchored, BookState

RPC_PER_SECOND = 3.0
"""The pace a public endpoint is read at, by default (F13). Testnet's RPC answered one request at a time at up to 8 a
second without a refusal and banned the address after a burst of parallel calls (HSK_FACTS, 2026-12-01); the core takes
3 a second and the gateway 4, so the stack stays under the measured 8."""
RPC_BURST = 3
RATE_LIMIT_PAUSE_S = 0.5
"""A rate-limited request without a ``Retry-After`` waits 0.5 s, then twice as long each time, before its next try."""
RATE_LIMIT_MAX_PAUSE_S = 300.0
"""The longest single wait, whatever the node asks: HSK Chain's public RPC answers a ban with ``Retry-After: 300``."""
RATE_LIMIT_BUDGET_S = 600.0
"""The most a request waits in all before it fails. A ban (Cloudflare 1015) lasts minutes, and an operator's decision
run outlives it rather than dying at its first 429 (seen 2026-12-01 on testnet: B8 stopped twice); a node that stays
shut is still reported."""

MANDATE_TUPLE = (
    "(uint64,uint64,uint128,uint128,uint128,uint16,uint32,uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16,"
    "uint16,uint16,uint32,uint16,uint16,uint32,uint32,bool)"
)
TRADE_TUPLE = "(address,bool,uint256,uint256,uint64,uint256)"
PLAN_TUPLE = "(address,address,uint24,int24,uint160,uint256,uint256,bytes32)"

# contract, function, argument types, return types
VIEWS: dict[str, tuple[str, str, tuple[str, ...], tuple[str, ...]]] = {
    "currentMandate": ("MandateVault", "currentMandate", (), (MANDATE_TUPLE,)),
    "mandateHash": ("MandateVault", "mandateHash", (), ("bytes32",)),
    "paused": ("MandateVault", "paused", (), ("bool",)),
    "entriesPaused": ("MandateVault", "entriesPaused", (), ("bool",)),
    "entriesPausedReason": ("MandateVault", "entriesPausedReason", (), ("bytes32",)),
    "agentState": (
        "MandateVault", "agentState", (),
        ("address", "uint64", "uint128", "uint128", "address", "uint64", "uint128", "uint64"),
    ),
    "riskState": (
        "MandateVault", "riskState", (),
        ("uint64", "uint128", "uint128", "uint16", "uint64", "uint256", "uint256", "uint64", "uint8", "uint64",
         "uint64"),
    ),
    "nav": ("MandateVault", "nav", (), ("uint256",)),
    "QUOTE": ("MandateVault", "QUOTE", (), ("address",)),
    "BOOK": ("MandateVault", "BOOK", (), ("address",)),
    "REFERENCE": ("MandateVault", "REFERENCE", (), ("address",)),
    "ROUTER": ("MandateVault", "ROUTER", (), ("address",)),
    "ROUTER_CODEHASH": ("MandateVault", "ROUTER_CODEHASH", (), ("bytes32",)),
    "pools": ("MandateVault", "pools", ("address",), ("(address,bool,uint24,bool,bool,uint128,bytes32)",)),
    "positions": ("MandateVault", "positions", ("address",), ("uint256", "uint256", "uint256", "uint64", "uint64")),
    "checkTrade": ("MandateVault", "checkTrade", (TRADE_TUPLE,), (PLAN_TUPLE,)),
    "sizeTierBps": ("DecisionBook", "sizeTierBps", (), ("uint16",)),
    "read": ("ReferenceFeed", "read", ("address",), ("int24", "uint64", "bool")),
}  # fmt: skip
POOL_VIEWS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "slot0": ((), ("uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool")),
    "liquidity": ((), ("uint128",)),
    "observe": (("uint32[]",), ("int56[]", "uint160[]")),
    "balanceOf": (("address",), ("uint256",)),
}


Block = int | str
"""A block by number, or by hash (``0x`` and 64 hex): a hash pins every read to one block even across a reorg."""


TAGS = frozenset({"latest", "safe", "finalized"})


def block_param(block: Block) -> Any:
    """The JSON-RPC block parameter: a number, a tag, or an EIP-1898 hash that must still be canonical."""
    if isinstance(block, str):
        if block in TAGS:
            return block
        if len(block) != 66 or not block.startswith("0x"):
            raise ChainError(f"{block!r} is neither a block hash nor one of {sorted(TAGS)}")
        return {"blockHash": block, "requireCanonical": True}
    return hex(block)


class ChainError(RuntimeError):
    """The node answered with an error that is not a revert, or not at all."""


class Reverted(Exception):
    """An ``eth_call`` that reverted, with its data. A plain exception: Python sets ``__traceback__`` on whatever it
    raises, which a frozen dataclass refuses."""

    def __init__(self, data: str) -> None:
        super().__init__(f"reverted with {data[:74]}")
        self.data = data


def selector(name: str, args: tuple[str, ...]) -> bytes:
    return keccak(f"{name}({','.join(args)})".encode("ascii"))[:4]


class Pacer:
    """One token bucket for every request this process sends to one endpoint (F13): the spine, the keeper and every
    other reader share it, so together they stay under what the node allows. Thread-safe; a request waits for a token
    rather than being refused."""

    def __init__(self, per_second: float, burst: int) -> None:
        if per_second <= 0 or burst < 1:
            raise ValueError("a pace needs a positive rate and a burst of at least one")
        self.per_second = per_second
        self.burst = burst
        self._tokens = float(burst)
        self._at = time.monotonic()
        self._lock = threading.Lock()

    def take(self) -> float:
        """Wait for a token; how long it waited, in seconds."""
        with self._lock:
            now = time.monotonic()
            self._tokens = min(self.burst, self._tokens + (now - self._at) * self.per_second)
            self._at = now
            wait = 0.0 if self._tokens >= 1 else (1 - self._tokens) / self.per_second
            self._tokens -= 1
        if wait > 0:
            time.sleep(wait)
        return wait


_PACERS: dict[str, Pacer] = {}
_PACERS_LOCK = threading.Lock()


def pacer_for(url: str) -> Pacer:
    """The process's one pacer for ``url``, at ``DARUMA_RPC_PER_SECOND`` (and ``DARUMA_RPC_BURST``) when set, else the
    measured default for a public endpoint (``RPC_PER_SECOND``)."""
    with _PACERS_LOCK:
        if url not in _PACERS:
            rate = float(os.environ.get("DARUMA_RPC_PER_SECOND", RPC_PER_SECOND))
            burst = int(os.environ.get("DARUMA_RPC_BURST", RPC_BURST))
            _PACERS[url] = Pacer(rate, burst)
        return _PACERS[url]


def rate_limit_pause(error: urllib.error.HTTPError, attempt: int) -> float:
    """How long to wait after a 429: the node's ``Retry-After`` in seconds when it gives one, else a growing pause;
    never longer than ``RATE_LIMIT_MAX_PAUSE_S``."""
    asked = error.headers.get("Retry-After") if error.headers is not None else None
    if asked is not None and asked.strip().isdigit():
        return min(float(str(asked).strip()), RATE_LIMIT_MAX_PAUSE_S)
    return min(RATE_LIMIT_PAUSE_S * (1 << attempt), RATE_LIMIT_MAX_PAUSE_S)


class Rpc:
    """JSON-RPC over HTTP with the standard library: one request at a time and a timeout. Only a request the node
    refused for its rate limit (HTTP 429, so never served) is sent again, after the wait the node asks for or a growing
    pause, for at most ``RATE_LIMIT_BUDGET_S`` in all; every other failure is raised at once."""

    def __init__(self, url: str, timeout_s: float = 20.0, pacer: Pacer | None = None) -> None:
        self.url = url
        self.timeout_s = timeout_s
        self._ids = count(1)
        # a local node (a fork, a test chain) is not rate-limited; every other endpoint shares the process's pacer
        local = url.startswith(("http://127.0.0.1", "http://localhost"))
        self.pacer = pacer if pacer is not None else (None if local else pacer_for(url))

    def request(self, method: str, params: list[Any]) -> Any:
        body = json.dumps({"jsonrpc": "2.0", "id": next(self._ids), "method": method, "params": params}).encode()
        # HSK Chain's public RPC refuses Python's default User-Agent with 403 (found 2026-11-28): name ourselves
        headers = {"content-type": "application/json", "user-agent": "daruma-core/0.1"}
        req = urllib.request.Request(self.url, body, headers)
        waited = 0.0
        attempt = 0
        while True:
            if self.pacer is not None:
                self.pacer.take()
            try:
                with urllib.request.urlopen(req, timeout=self.timeout_s) as res:
                    answer = json.loads(res.read())
                break
            except urllib.error.HTTPError as error:
                pause = rate_limit_pause(error, attempt) if error.code == 429 else None
                if pause is None or waited + pause > RATE_LIMIT_BUDGET_S:
                    raise ChainError(f"{method}: HTTP {error.code} from the node") from error
                time.sleep(pause)
                waited += pause
                attempt += 1
            except (OSError, ValueError) as error:
                raise ChainError(f"{method}: {error}") from error
        if "error" in answer:
            err = answer["error"]
            data = err.get("data")
            if isinstance(data, str) and data.startswith("0x"):
                raise Reverted(data)
            if "revert" in str(err.get("message", "")).lower():
                raise Reverted("0x")
            raise ChainError(f"{method}: {err}")
        return answer["result"]

    def call(self, to: str, data: bytes, block: Block) -> bytes:
        result = self.request("eth_call", [{"to": to, "data": "0x" + data.hex()}, block_param(block)])
        return bytes.fromhex(str(result)[2:])


def call_view(rpc: Rpc, to: str, name: str, args: tuple[str, ...], out: tuple[str, ...], values: tuple[Any, ...],
              block: Block) -> tuple[Any, ...]:  # fmt: skip
    raw = rpc.call(to, selector(name, args) + encode(list(args), list(values)), block)
    try:
        return tuple(decode(list(out), raw))
    except DecodingError as error:
        raise ChainError(f"{name} at {to} answered {len(raw)} bytes that do not decode as {out}") from error


def view(rpc: Rpc, to: str, key: str, block: Block, *values: Any) -> tuple[Any, ...]:
    _, name, args, out = VIEWS[key]
    return call_view(rpc, to, name, args, out, values, block)


def mean_tick(rpc: Rpc, pool: str, window: int, block: Block) -> int | None:
    """``Twap.tryMeanTick(pool, window, 0)``: the mean tick rounded toward negative infinity, or None."""
    try:
        cumulatives, _ = call_view(rpc, pool, "observe", *POOL_VIEWS["observe"], ([window, 0],), block)
    except (Reverted, ChainError):
        return None
    delta = cumulatives[1] - cumulatives[0]
    tick = abs(delta) // window * (1 if delta >= 0 else -1)
    if delta < 0 and delta % window != 0:
        tick -= 1
    return int(tick)


def read_vault(rpc: Rpc, vault: str, pool: str, chain_id: int, block: Block) -> tuple[VaultFacts, PoolConfig, str, str]:
    """The vault's state for one pool, and the book and reference it is linked to."""
    (m,) = view(rpc, vault, "currentMandate", block)
    mandate = Mandate(*m)
    (h,) = view(rpc, vault, "mandateHash", block)
    (cfg,) = view(rpc, vault, "pools", block, pool)
    config = PoolConfig(pool, cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], cfg[5], "0x" + cfg[6].hex())
    agent = view(rpc, vault, "agentState", block)
    risk = view(rpc, vault, "riskState", block)
    (quote,) = view(rpc, vault, "QUOTE", block)
    (book,) = view(rpc, vault, "BOOK", block)
    (reference,) = view(rpc, vault, "REFERENCE", block)
    pos = view(rpc, vault, "positions", block, config.asset)
    (tier,) = view(rpc, book, "sizeTierBps", block)
    (quote_balance,) = call_view(rpc, quote, "balanceOf", *POOL_VIEWS["balanceOf"], (vault,), block)
    asset_balance = 0
    if int(config.asset, 16) != 0:
        (asset_balance,) = call_view(rpc, config.asset, "balanceOf", *POOL_VIEWS["balanceOf"], (vault,), block)
    (reason,) = view(rpc, vault, "entriesPausedReason", block)
    facts = VaultFacts(
        chain_id=chain_id,
        vault=vault,
        quote_token=quote,
        mandate=mandate,
        mandate_hash_on_chain="0x" + h.hex(),
        paused=view(rpc, vault, "paused", block)[0],
        entries_paused=view(rpc, vault, "entriesPaused", block)[0],
        entries_paused_reason=reason.rstrip(b"\0").decode("utf-8", "replace"),
        agent=agent[0],
        agent_expiry=agent[1],
        agent_budget_quote=agent[2],
        agent_spent_quote=agent[3],
        day=risk[0],
        day_notional=risk[1],
        day_cost=risk[2],
        day_trades=risk[3],
        last_trade_at=risk[4],
        day_start_nav=risk[5],
        hwm_nav=risk[6],
        loss_day=risk[7],
        ladder_step=risk[8],
        ladder_until=risk[9],
        last_heartbeat=risk[10],
        nav=view(rpc, vault, "nav", block)[0],
        quote_balance=quote_balance,
        asset_balance=asset_balance,
        position=PositionView(*pos),
        size_tier_bps=tier,
    )
    return facts, config, book, reference


def code_hash(rpc: Rpc, address: str, block: Block) -> str:
    """``address.codehash`` at the block: the Keccak-256 of its code (of empty code for an account without any)."""
    code = str(rpc.request("eth_getCode", [address, block_param(block)]))
    return "0x" + keccak(bytes.fromhex(code[2:])).hex()


def code_unchanged(rpc: Rpc, vault: str, config: PoolConfig, block: Block) -> bool:
    """``TradeGates.checkCode``: the router and the asset still run the code they had when they were listed."""
    (router,) = view(rpc, vault, "ROUTER", block)
    (pinned,) = view(rpc, vault, "ROUTER_CODEHASH", block)
    return (
        code_hash(rpc, router, block) == "0x" + pinned.hex()
        and code_hash(rpc, config.asset, block) == config.asset_code_hash.lower()
    )


def read_pool(
    rpc: Rpc,
    vault: str,
    config: PoolConfig,
    reference: str,
    twap_window: int,
    now: int,
    certified: bool,
    block: Block,
) -> PoolFacts:
    """The pool and its world reference at the block. ``certified`` is the token safety check's verdict (PRD P11)."""
    slot0 = call_view(rpc, config.pool, "slot0", *POOL_VIEWS["slot0"], (), block)
    (liquidity,) = call_view(rpc, config.pool, "liquidity", *POOL_VIEWS["liquidity"], (), block)
    ref_tick, ref_at, ref_fresh = view(rpc, reference, "read", block, config.pool)
    return PoolFacts(
        config=config,
        twap_tick=mean_tick(rpc, config.pool, twap_window, block),
        twap_window=twap_window,
        spot_tick=slot0[1],
        spot_sqrt=slot0[0],
        liquidity=liquidity,
        unlocked=slot0[6],
        code_unchanged=code_unchanged(rpc, vault, config, block),
        token_certified=certified,
        ref_tick=ref_tick,
        ref_fresh=ref_fresh,
        ref_age_s=max(0, now - ref_at),
    )


def simulate(rpc: Rpc, vault: str, agent: str, trade: Trade, block: Block) -> Simulation:
    """``checkTrade`` as the agent, at the block: the vault's own verdict and its strictest floor."""
    args = (TRADE_TUPLE,)
    data = selector("checkTrade", args) + encode(list(args), [(trade.pool, trade.buy, trade.amount_in, trade.min_out,
                                                               trade.deadline, trade.decision_id)])  # fmt: skip
    try:
        result = rpc.request("eth_call", [{"from": agent, "to": vault, "data": "0x" + data.hex()}, block_param(block)])
    except Reverted as r:
        return Simulation(passed=False, revert=r.data, vault_min_out=0, stage=SimulationStage.VAULT)
    (plan,) = decode([PLAN_TUPLE], bytes.fromhex(str(result)[2:]))
    return Simulation(passed=True, revert=None, vault_min_out=plan[6], stage=SimulationStage.VAULT)


ANCHORED_TOPIC = "0x" + keccak(b"Anchored(uint256,bytes32,uint64,uint64,bytes32)").hex()
LOG_PAGE_BLOCKS = 5_000
"""HSK Chain's RPC answers ``eth_getLogs`` over 5,000 blocks and refuses 9,999 (research/hsk/HSK_FACTS.md)."""


def read_anchors(rpc: Rpc, book: str, from_block: int, to_block: int) -> list[Anchored]:
    """Every ``Anchored`` event of the book between two blocks, in order, read in pages the RPC accepts."""
    out: list[Anchored] = []
    start = from_block
    while start <= to_block:
        end = min(to_block, start + LOG_PAGE_BLOCKS - 1)
        logs = rpc.request(
            "eth_getLogs",
            [{"address": book, "topics": [ANCHORED_TOPIC], "fromBlock": hex(start), "toBlock": hex(end)}],
        )
        for log in logs:
            index = int(log["topics"][1], 16)
            root, from_record, to_record, prev = decode(
                ["bytes32", "uint64", "uint64", "bytes32"], bytes.fromhex(str(log["data"])[2:])
            )
            out.append(
                Anchored(index, "0x" + root.hex(), from_record, to_record, "0x" + prev.hex(), log["transactionHash"],
                         int(log["blockNumber"], 16))
            )  # fmt: skip
        start = end + 1
    out.sort(key=lambda a: a.index)
    return out


def read_book_state(rpc: Rpc, book: str, block: Block) -> BookState:
    """The book's own count and last root at the block: what a list of ``Anchored`` events must account for."""
    (count,) = call_view(rpc, book, "anchorCount", (), ("uint256",), (), block)
    (root,) = call_view(rpc, book, "lastRoot", (), ("bytes32",), (), block)
    (last,) = call_view(rpc, book, "lastAnchoredRecord", (), ("uint64",), (), block)
    return BookState(anchor_count=int(count), last_root="0x" + root.hex(), last_anchored_record=int(last))


DECISION_TUPLE = (
    "(bytes32,bytes32,uint64,uint64,uint8,bool,bool,bool,bool,bool,(address,bool,int24,uint16,uint32,bool),int24,int24,"
    "int24,uint32)"
)
STATUS = {1: "committed", 2: "revealed", 3: "settled", 4: "unrevealed"}


@dataclass(frozen=True)
class KeeperPool:
    """One listed pool as the keeper sees it: the vault's asset for it, the feed's state, spot and the reference."""

    pool: str
    asset: str
    feed: FeedState
    spot_tick: int
    ref_tick: int
    ref_fresh: bool
    listed: bool = True
    """False for the pool of an open decision that the vault no longer lists: its reference is kept only so that the
    decision settles on a fresh one."""


@dataclass(frozen=True)
class KeeperFacts:
    """What the keeper reads at one block: every listed pool with its feed, the book's open decisions, the vault's day,
    every listed position with its fired exit, and what the watch alerts need."""

    pools: list[KeeperPool]
    open_decisions: list[OpenDecision]
    oldest_open: int
    vault_day: int
    positions: list[Position]
    agent_heartbeat: int
    heartbeat_timeout: int
    max_ref_dev: int
    quote: str
    errors: list[tuple[str, str]]
    """Pools that could not be read this pass, as (pool, why): their duties wait for the next pass."""

    def pool(self, address: str) -> KeeperPool:
        for p in self.pools:
            if p.pool.lower() == address.lower():
                return p
        raise KeyError(f"{address} is not a listed pool")


def read_keeper_facts(rpc: Rpc, vault: str, block: Block, max_open: int = 2_048) -> KeeperFacts:
    """Every listed pool; every open decision from the oldest open one, read in full (a decision never revealed holds
    ``oldestOpen`` for eight days, so a fixed window would leave later ones unread); and for each position, whether the
    vault would take ``stopOut`` from the keeper now."""
    (feed_addr,) = view(rpc, vault, "REFERENCE", block)
    (book,) = view(rpc, vault, "BOOK", block)
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), block)
    (count,) = call_view(rpc, book, "count", (), ("uint256",), (), block)
    oldest, _ = call_view(rpc, book, "oldestOpen", (), ("uint256", "uint64"), (), block)
    decisions: list[OpenDecision] = []
    for i in range(int(oldest), min(int(count), int(oldest) + max_open)):
        (d,) = call_view(rpc, book, "decision", ("uint256",), (DECISION_TUPLE,), (i,), block)
        status = STATUS.get(int(d[4]), "none")
        if status in {"committed", "revealed"}:
            decisions.append(OpenDecision(i, status, int(d[3]), int(d[10][4]), str(d[10][0])))
    (day,) = call_view(rpc, vault, "day", (), ("uint64",), (), block)
    (m,) = view(rpc, vault, "currentMandate", block)
    mandate = Mandate(*m)
    risk = view(rpc, vault, "riskState", block)
    (n_pools,) = call_view(rpc, vault, "poolCount", (), ("uint256",), (), block)
    positions: list[Position] = []
    pools: list[KeeperPool] = []
    errors: list[tuple[str, str]] = []
    listed: set[str] = set()
    for i in range(int(n_pools)):
        (p,) = call_view(rpc, vault, "poolList", ("uint256",), ("address",), (i,), block)
        listed.add(str(p).lower())
        try:  # one pool failing to read must not stop the other pools' duties, the settlements or the day
            (cfg_p,) = view(rpc, vault, "pools", block, p)
            asset = str(cfg_p[0])
            pools.append(_keeper_pool(rpc, feed_addr, str(p), asset, block))
            qty = int(view(rpc, vault, "positions", block, asset)[0])
            (reason,) = call_view(rpc, vault, "stopStatus", ("address",), ("uint8",), (asset,), block)
            refused = ""
            if qty > 0 and int(reason) != 0:
                refused = _stop_refusal(rpc, feed_addr, p, mandate, block)
            positions.append(Position(asset, qty, StopReason(int(reason)), refused))
        except (ChainError, Reverted, DecodingError) as error:
            errors.append((str(p), f"the pool {p} could not be read, so its reference and stop wait a pass: {error}"))
    for d in decisions:  # a revealed decision about a pool since delisted still settles on a fresh reference
        if d.status != "revealed" or d.pool.lower() in listed or int(d.pool, 16) == 0:
            continue
        listed.add(d.pool.lower())
        try:
            t0 = call_view(rpc, d.pool, "token0", (), ("address",), (), block)[0]
            t1 = call_view(rpc, d.pool, "token1", (), ("address",), (), block)[0]
            asset = str(t1 if str(t0).lower() == str(quote).lower() else t0)
            pools.append(_keeper_pool(rpc, feed_addr, d.pool, asset, block, listed=False))
        except (ChainError, Reverted, DecodingError) as error:
            errors.append((d.pool, f"decision {d.id}'s pool {d.pool} could not be read: {error}"))
    return KeeperFacts(pools, decisions, int(oldest), int(day), positions, int(risk[10]), mandate.heartbeat_timeout,
                       mandate.max_ref_dev_bps, str(quote), errors)  # fmt: skip


def _keeper_pool(rpc: Rpc, feed: str, pool: str, asset: str, block: Block, listed: bool = True) -> KeeperPool:
    cfg = call_view(rpc, feed, "configOf", ("address",), ("bool", "uint24", "uint24", "uint32", "uint32"),
                    (pool,), block)  # fmt: skip
    ref = call_view(rpc, feed, "refOf", ("address",), ("int24", "uint64", "uint24"), (pool,), block)
    ref_tick, _, ref_fresh = view(rpc, feed, "read", block, pool)
    state = FeedState(bool(cfg[0]), int(cfg[1]), int(cfg[2]), int(cfg[3]), int(cfg[4]), int(ref[0]), int(ref[1]),
                      int(ref[2]))  # fmt: skip
    spot = int(call_view(rpc, pool, "slot0", *POOL_VIEWS["slot0"], (), block)[1])
    return KeeperPool(pool, asset, state, spot, int(ref_tick), bool(ref_fresh), listed)


def _stop_refusal(rpc: Rpc, feed: str, pool: str, mandate: Mandate, block: Block) -> str:
    """Why ``VaultLedger.stopOut`` would refuse a caller who is not the owner, or empty: the world price must be
    fresh, the TWAP within the exit band of it, and spot within the exit band of the TWAP."""
    tick, _, fresh = view(rpc, feed, "read", block, pool)
    if not fresh:
        return "the world price is stale (ReferenceStale)"
    twap = mean_tick(rpc, pool, mandate.twap_window, block)
    if twap is None:
        return "the pool has no TWAP (TwapUnavailable)"
    band = mandate.exit_slip_bps
    if abs(twap - int(tick)) > band:
        return f"the TWAP is {twap - int(tick)} ticks from the world, band {band} (PoolOffReference)"
    spot = int(call_view(rpc, pool, "slot0", *POOL_VIEWS["slot0"], (), block)[1])
    if abs(spot - twap) > band:
        return f"spot is {spot - twap} ticks from the TWAP, band {band} (SpotOffAnchor)"
    return ""


def read_balances(rpc: Rpc, vault: str, block: Block) -> list[tuple[str, int, int]]:
    """Every token the vault books (the quote token and each listed pool's asset): its balance and the vault's book of
    it, at one block (PRD P10)."""
    (quote,) = call_view(rpc, vault, "QUOTE", (), ("address",), (), block)
    tokens = [str(quote)]
    (n,) = call_view(rpc, vault, "poolCount", (), ("uint256",), (), block)
    for i in range(int(n)):
        (pool,) = call_view(rpc, vault, "poolList", ("uint256",), ("address",), (i,), block)
        (cfg,) = view(rpc, vault, "pools", block, pool)
        if str(cfg[0]).lower() not in {t.lower() for t in tokens}:
            tokens.append(str(cfg[0]))
    out: list[tuple[str, int, int]] = []
    for t in tokens:
        (actual,) = call_view(rpc, t, "balanceOf", ("address",), ("uint256",), (vault,), block)
        (booked,) = call_view(rpc, vault, "bookBalance", ("address",), ("uint256",), (t,), block)
        out.append((t, int(actual), int(booked)))
    return out
