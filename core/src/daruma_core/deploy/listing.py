"""Listing the network's pools in the vault, one at a time, from what the chain says now.

The vault holds one pending pool. A pool is queued by the owner, applied by anyone once the loosening delay has passed,
and expires seven days after that. Every run reads the vault's list and its pending pool rather than trusting a file,
so it resumes wherever a run stopped. Two states stop it and say why. One is a pool the manifest queued that is now
neither pending nor listed: the guardian cancelled it, and the tool never queues over a guardian's veto unless told to.
The other is a pool someone else queued and that is still live: the tool waits for it to be applied or to expire.

A pool with too little written history is filled first on testnet (``FillHistory.s.sol``: real round trips, one per
block); on mainnet nothing is traded and the run stops with the reason.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from daruma_core.chain.reader import MANDATE_TUPLE, Rpc, call_view

if TYPE_CHECKING:
    from daruma_core.deploy.tool import Manifest, Settings

APPLY_WINDOW_S = 7 * 86_400
FILL_AMOUNT_WEI = 10**16
"""Each testnet fill swap sells 0.01 of the wrapped native token: enough to trade, nothing to move the price."""
FILL_ROUNDS = 4
FILL_MARGIN = 3
"""Swaps beyond the count needed, for any two that share a block and write one observation."""
FILL_GAS_PER_SWAP = 250_000
"""An approval and a swap through SwapRouter02, with room (a swap measured about 120,000 gas on mainnet)."""
FILL_GAS_FIXED = 200_000
"""The wrap and the allowance resets."""
SLOT0 = ("uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool")
PENDING = ("address", "uint128", "uint64")


def history(rpc: Rpc, vault: str, pool: str) -> tuple[int, int, bool]:
    """The pool's write index and written observations, and whether the vault would take its history now."""
    s0 = call_view(rpc, pool, "slot0", (), SLOT0, (), "latest")
    (minimum,) = call_view(rpc, vault, "MIN_CARDINALITY", (), ("uint16",), (), "latest")
    window = int(call_view(rpc, vault, "currentMandate", (), (MANDATE_TUPLE,), (), "latest")[0][20])
    card = int(s0[3])
    return int(s0[2]), card, card >= int(minimum) and card * 2 >= window


def fill_history(st: Settings, m: Manifest, pool: str) -> None:
    from daruma_core.deploy.tool import DeployError, forge, rpc_for

    rpc = rpc_for(st)
    vault = m.data["contracts"]["vault"]
    index, card, ready = history(rpc, vault, pool)
    if ready:
        return
    if st.network.chain_id != 133:
        raise DeployError(f"the pool {pool} holds {card} observations, too few for the vault; on mainnet nothing is "
                          "traded to fill it")  # fmt: skip
    record = m.data.setdefault("filled", {}).setdefault(pool, {"before": card, "swaps": 0, "rounds": 0})
    for _ in range(FILL_ROUNDS):
        swaps = card - index + FILL_MARGIN
        _afford(st, rpc, swaps)
        forge(st, ["script", "script/FillHistory.s.sol", "--sig", "run(address,uint256,uint256)", pool, str(swaps),
                   str(FILL_AMOUNT_WEI), "--broadcast", "--slow"])  # fmt: skip
        record["swaps"] += swaps
        record["rounds"] += 1
        record.setdefault("transactions", []).extend(fill_transactions(st))
        index, card, ready = history(rpc, vault, pool)
        m.save(st.manifest_path)
        if ready:
            record["after"] = card
            m.save(st.manifest_path)
            return
    raise DeployError(f"the pool {pool} still holds {card} observations after {record['swaps']} swaps")


def fill_transactions(st: Settings) -> list[str]:
    """The hashes of the transactions the last fill round sent, from forge's record of it."""
    from daruma_core.deploy.tool import broadcast_dir

    path = broadcast_dir(st) / "FillHistory.s.sol" / str(st.network.chain_id) / "run-latest.json"
    run = json.loads(path.read_text(encoding="utf-8"))
    return [str(t["hash"]) for t in run.get("transactions", []) if t.get("hash")]


def _afford(st: Settings, rpc: Rpc, swaps: int) -> None:
    """Refuse a fill the deployer cannot pay for, before any of it is sent: half done, it lists nothing."""
    from daruma_core.deploy.tool import DeployError, deployer

    price = int(rpc.request("eth_gasPrice", []), 16)
    need = FILL_AMOUNT_WEI + (swaps * FILL_GAS_PER_SWAP + FILL_GAS_FIXED) * price * 2
    bal = int(rpc.request("eth_getBalance", [deployer(st), "latest"]), 16)
    if bal < need:
        raise DeployError(f"filling the history takes {swaps} swaps, about {need / 1e18:.4f} HSK at twice today's "
                          f"gas price; the deployer holds {bal / 1e18:.4f}")  # fmt: skip


def _listed(rpc: Rpc, vault: str) -> set[str]:
    (count,) = call_view(rpc, vault, "poolCount", (), ("uint256",), (), "latest")
    return {str(call_view(rpc, vault, "poolList", ("uint256",), ("address",), (i,), "latest")[0]).lower()
            for i in range(int(count))}  # fmt: skip


def list_pools(st: Settings, m: Manifest) -> str:
    """Advance the pools as far as the vault allows now: ``listed``, ``waiting until <time>``, or a stop that names
    why (``cancelled: …``, ``blocked: …``)."""
    from daruma_core.deploy.tool import forge, rpc_for

    rpc = rpc_for(st)
    vault = m.data["contracts"]["vault"]
    pools: dict[str, Any] = m.data["pools"]
    for pool in list(pools):
        if pool.lower() in _listed(rpc, vault):
            pools[pool] = "listed"
            continue
        pending, _, at = call_view(rpc, vault, "pendingPoolState", (), PENDING, (), "latest")
        now = int(rpc.request("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
        live = int(pending, 16) != 0 and now <= int(at) + APPLY_WINDOW_S
        if str(pending).lower() == pool.lower() and live:
            if now < int(at):
                pools[pool] = f"queued, applies from {int(at)}"
                return f"waiting until {int(at)}"
            forge(st, ["script", "script/ListPool.s.sol", "--sig", "applyPending(address)", vault, "--broadcast"])
            pools[pool] = "listed"
            continue
        if live:
            until = int(at) + APPLY_WINDOW_S
            return f"blocked: {pending} is pending in the vault until {until}; it must be applied or expire first"
        expired = str(pending).lower() == pool.lower() and int(pending, 16) != 0
        allowed = {p.lower() for p in st.requeue}
        if str(pools[pool]).startswith("queued") and not expired and pool.lower() not in allowed:
            return (f"cancelled: {pool} was queued and is no longer pending; the guardian may have vetoed it, so it "
                    "is not queued again without --requeue")  # fmt: skip
        if pool.lower() in allowed:
            # one override for one veto: a later cancel stops the tool again
            st.requeue = tuple(p for p in st.requeue if p.lower() != pool.lower())
        fill_history(st, m, pool)
        forge(st, ["script", "script/ListPool.s.sol", "--sig", "queue(address,address)", vault, pool, "--broadcast"])
        (_, _, at) = call_view(rpc, vault, "pendingPoolState", (), PENDING, (), "latest")
        pools[pool] = f"queued, applies from {int(at)}"
        return f"waiting until {int(at)}"
    return "listed"
