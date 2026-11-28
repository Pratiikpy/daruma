"""A deployment, as a manifest records it, checked against the chain: what the deploy tool runs after broadcasting and
what ``check.py`` runs for a visitor.

Runtime code alone does not pin a contract: a different constructor could write other immutables beside the same code.
So each contract's creation transaction is read back too. Its input must be the compiled creation code (libraries
linked) followed by constructor arguments, and every argument must be the value it should be: HSKSwap's router,
factory and USDT from the independent table below, the other contracts at their recorded addresses, the owner,
guardian, keeper and delay recorded. The constructor is the compiled, reviewed code, so with its code and arguments
pinned every immutable it writes is pinned. Each library's CREATE2 transaction must carry its compiled creation code,
and the address CREATE2 gives that code must be the library's address. Then the runtime code is compared byte for
byte, and the wiring is read through the contracts' getters.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from eth_abi.abi import decode
from eth_abi.exceptions import DecodingError
from eth_hash.auto import keccak

from daruma_core.chain.reader import ChainError, Reverted, Rpc, call_view
from daruma_core.deploy import artifacts

CONTRACTS = {
    "feed": ("src/ReferenceFeed.sol", "ReferenceFeed"),
    "book": ("src/DecisionBook.sol", "DecisionBook"),
    "vault": ("src/MandateVault.sol", "MandateVault"),
}
CREATE2_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c"
"""The deterministic deployer forge places libraries through (present on HSK Chain mainnet and testnet)."""
LIBRARY_SALT = bytes(32)
"""The salt forge gives every library it places (read from its broadcast records)."""
HSKSWAP: dict[int, dict[str, str]] = {
    177: {
        "router": "0x2c16f75b95cf1390c328ab70e2cee7f4b80bd8f3",
        "factory": "0x972ca9d1662f5e029cd18327d29026532e84c742",
        "usdt": "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029",
    },
    133: {
        "router": "0xa6914e66690c6794244b5f66a09eaebf66254237",
        "factory": "0x2dc2c21d1049f786c535bf9d45f999db5474f3a0",
        "usdt": "0x98b6173a8b7dfc52ce8bc88f1184a918a1ccaa4f",
    },
}  # fmt: skip
"""HSKSwap's router, factory and USDT per chain, kept apart from the deploy script's own table (``research/hsk``,
checked on chain 2026-11-27): a script edited to name other addresses is caught here."""
BOOK_ARGS = (20, 5000, (2000, 2500, 3000), (10_000, 7500, 2500))
"""``DecisionBook``'s cold-start count and size, Brier tiers and size tiers, as the deploy script passes them."""


def _code(rpc: Rpc, address: str) -> bytes:
    return bytes.fromhex(str(rpc.request("eth_getCode", [address, "latest"]))[2:])


def _lower(x: Any) -> Any:
    if isinstance(x, str):
        return x.lower()
    if isinstance(x, (list, tuple)):
        return tuple(_lower(v) for v in x)
    return x


def _tx_for(data: dict[str, Any], contract: str) -> dict[str, Any] | None:
    for t in data.get("transactions", []):
        if t.get("contract") == contract and t.get("kind") in {"CREATE", "CREATE2"}:
            found: dict[str, Any] = t
            return found
    return None


def _expected_args(key: str, data: dict[str, Any], chain: int) -> tuple[Any, ...] | None:
    c, hs = data["contracts"], HSKSWAP[chain]
    if key == "feed":
        return (data["deployer"], data["keeper"])
    if key == "book":
        return (data["deployer"], c["feed"], *BOOK_ARGS)
    return (data["deployer"], data["guardian"], hs["router"], hs["factory"], hs["usdt"], c["book"], c["feed"],
            int(data["loosenDelayS"]))  # fmt: skip


def creation_problems(rpc: Rpc, out_dir: Path, data: dict[str, Any], chain: int) -> list[str]:
    """Every contract's and library's creation transaction against the compiled creation code and the right
    constructor arguments."""
    problems: list[str] = []
    libs: dict[str, str] = data["libraries"]
    for key, (source, name) in CONTRACTS.items():
        art = artifacts.load(out_dir, source, name)
        t = _tx_for(data, name)
        if t is None:
            problems.append(f"the manifest records no creation transaction for {name}")
            continue
        tx = rpc.request("eth_getTransactionByHash", [t["hash"]])
        receipt = rpc.request("eth_getTransactionReceipt", [t["hash"]])
        if tx is None or receipt is None:
            problems.append(f"{name}'s creation transaction {t['hash']} is not on this chain")
            continue
        if str(tx["from"]).lower() != data["deployer"].lower():
            problems.append(f"{name} was created by {tx['from']}, not the recorded deployer")
        if str(receipt.get("contractAddress") or "").lower() != c_addr(data, key):
            problems.append(
                f"{name}'s creation transaction made {receipt.get('contractAddress')}, not {c_addr(data, key)}"
            )
        found, args = artifacts.creation_args(art, bytes.fromhex(str(tx["input"])[2:]), libs)
        problems += found
        if found:
            continue
        types = [artifacts.abi_type(i) for i in art.constructor or []]
        try:
            values = decode(types, args)
        except (DecodingError, ValueError) as error:
            problems.append(f"{name}'s constructor arguments do not decode: {error}")
            continue
        want = _expected_args(key, data, chain)
        assert want is not None
        got = _lower(values[: len(want)])
        if got != _lower(want):
            problems.append(f"{name} was built with {got}, not {_lower(want)}")
        if key == "vault":
            problems += _mandate_problems(rpc, list(values[-1]), data, chain)
            data.setdefault("initialMandate", list(values[-1]))
    for lib, addr in libs.items():
        # a CREATE2 address is fixed by the deployer, the salt and the exact creation code: a library found where
        # forge's salt and the compiled code must land was made by that code, whether this deploy placed it or an
        # earlier one did (forge reuses a library already there), so no transaction is needed to prove it
        source, name = lib.rsplit(":", 1)
        art = artifacts.load(out_dir, source, name)
        found, init = artifacts.linked_creation(art, libs)
        problems += found
        if not found and artifacts.create2_address(CREATE2_DEPLOYER, LIBRARY_SALT, init) != addr.lower():
            problems.append(f"{name} at {addr} is not where its compiled code lands through the deterministic deployer")
    return problems


USDT_DECIMALS = {177: 6, 133: 18}
EXPIRY_SLACK_S = 3_600
"""How long before the deploy's first block the script may have simulated, and so set the expiry from."""


def initial_mandate(chain: int) -> dict[str, int | bool]:
    """``Deploy.initialMandate`` written out, in the quote token's units: the first mandate the vault must hold."""
    usd = 10 ** USDT_DECIMALS[chain]
    return {"version": 1, "max_trade_quote": 20 * usd, "daily_notional_quote": 100 * usd, "daily_cost_quote": 2 * usd,
            "max_trades_per_day": 10, "cooldown": 600, "max_asset_bps": 6000, "min_cash_bps": 3000,
            "max_slippage_bps": 100, "max_spot_twap_bps": 150, "max_ref_dev_bps": 300, "max_impact_bps": 100,
            "daily_loss_bps": 500, "min_trade_prob_bps": 5500, "stop_loss_bps": 500, "trailing_bps": 0,
            "max_holding": 0, "take_profit_bps": 0, "exit_slip_bps": 100, "twap_window": 450,
            "heartbeat_timeout": 7200, "close_on_halt": True}  # fmt: skip


def _mandate_problems(rpc: Rpc, values: list[Any], data: dict[str, Any], chain: int) -> list[str]:
    from daruma_core.chain.vault import Mandate

    got = dict(zip(list(Mandate.__dataclass_fields__), values, strict=True))
    problems = [f"the vault's first mandate sets {k} to {got[k]}, not {v}" for k, v in initial_mandate(chain).items()
                if got[k] != v]  # fmt: skip
    days = int(data.get("mandateDays", 30))
    first = min(int(t["block"]) for t in data["transactions"])
    at = int(rpc.request("eth_getBlockByNumber", [hex(first), False])["timestamp"], 16)
    # the script sets the expiry from the block time it simulated in, shortly before the deploy's first block
    if not at + days * 86_400 - EXPIRY_SLACK_S <= int(got["expiry"]) <= at + days * 86_400:
        problems.append(f"the vault's first mandate expires at {got['expiry']}, not {days} days after the deploy")
    return problems


def c_addr(data: dict[str, Any], key: str) -> str:
    return str(data["contracts"][key]).lower()


def _read(rpc: Rpc, to: str, fn: str, out: tuple[str, ...], problems: list[str], args: tuple[Any, ...] = (),
          types: tuple[str, ...] = ()) -> tuple[Any, ...] | None:  # fmt: skip
    try:
        return call_view(rpc, to, fn, types, out, args, "latest")
    except (ChainError, Reverted, DecodingError) as error:  # a wrong address answers nothing or reverts
        problems.append(f"{fn}() could not be read at {to}: {error!r}")
        return None


def wiring_problems(rpc: Rpc, data: dict[str, Any], chain: int) -> list[str]:
    """The contracts' getters: each other's addresses, the roles, HSKSwap's addresses, the router's code hash, the
    delay, the vault's signing domain, and the feed's bounds for every pool the manifest names."""
    problems: list[str] = []
    c, hs = data["contracts"], HSKSWAP[chain]
    want = {
        ("vault", "REFERENCE"): c["feed"], ("vault", "BOOK"): c["book"], ("vault", "owner"): data["deployer"],
        ("vault", "guardian"): data["guardian"], ("vault", "ROUTER"): hs["router"], ("vault", "FACTORY"): hs["factory"],
        ("vault", "QUOTE"): hs["usdt"], ("book", "vault"): c["vault"], ("book", "referenceFeed"): c["feed"],
        ("book", "owner"): data.get("owner", data["deployer"]), ("feed", "keeper"): data["keeper"],
        ("feed", "owner"): data.get("owner", data["deployer"]),
    }  # fmt: skip
    for (where, fn), value in want.items():
        got = _read(rpc, c[where], fn, ("address",), problems)
        if got is not None and str(got[0]).lower() != value.lower():
            problems.append(f"{where}.{fn}() is {got[0]}, not {value}")
    delay = _read(rpc, c["vault"], "LOOSEN_DELAY", ("uint32",), problems)
    if delay is not None and int(delay[0]) != int(data["loosenDelayS"]):
        problems.append(f"the vault's loosening delay is {delay[0]} s, not {data['loosenDelayS']}")
    pinned = _read(rpc, c["vault"], "ROUTER_CODEHASH", ("bytes32",), problems)
    if pinned is not None and bytes(pinned[0]) != keccak(_code(rpc, hs["router"])):
        problems.append("the vault pinned a router code hash that is not the router's code")
    dom = _read(rpc, c["vault"], "eip712Domain", ("bytes1", "string", "string", "uint256", "address", "bytes32",
                                                  "uint256[]"), problems)  # fmt: skip
    if dom is not None and (dom[1], dom[2], int(dom[3]), str(dom[4]).lower()) != (
        "Daruma MandateVault", "1", chain, c["vault"].lower()
    ):  # fmt: skip
        problems.append(f"the vault signs in the domain {dom[1:5]}")
    for pool, state in data.get("pools", {}).items():
        if not (state == "listed" or str(state).startswith("queued")):
            continue  # configured when it is listed
        cfg = _read(rpc, c["feed"], "configOf", ("bool", "uint24", "uint24", "uint32", "uint32"), problems, (pool,),
                    ("address",))  # fmt: skip
        if cfg is not None and not cfg[0]:
            problems.append(f"the feed is not configured for {pool}")
    return problems


def code_problems(rpc: Rpc, contracts_dir: Path, data: dict[str, Any]) -> tuple[list[str], dict[str, str], str]:
    """Every way the deployment differs from the compiled code and the intended wiring; with the compiled hashes and
    the compiler. Reads only the manifest, the artifacts and the chain."""
    out_dir = contracts_dir / "out"
    chain = int(data["chainId"])
    if chain not in HSKSWAP:
        return [f"chain {chain} is neither HSK Chain mainnet nor testnet"], {}, ""
    problems: list[str] = []
    hashes: dict[str, str] = {}
    compiler = ""
    libs: dict[str, str] = data["libraries"]
    for key, (source, name) in CONTRACTS.items():
        art = artifacts.load(out_dir, source, name)
        addr = c_addr(data, key)
        code = _code(rpc, addr)
        found = artifacts.mismatches(art, code, libs, addr)
        recorded = {k: v.lower() for k, v in libs.items() if k in art.links}
        if art.links and not found and artifacts.linked_libraries(art, code) != recorded:
            found.append(f"{name} links other library addresses than the deploy recorded")
        problems += found
        hashes[art.name] = artifacts.compiled_hash(art)
        compiler = art.compiler
    for lib, addr in libs.items():
        source, name = lib.rsplit(":", 1)
        art = artifacts.load(out_dir, source, name)
        problems += artifacts.mismatches(art, _code(rpc, addr), libs, addr)
        hashes[art.name] = artifacts.compiled_hash(art)
    problems += creation_problems(rpc, out_dir, data, chain)
    problems += wiring_problems(rpc, data, chain)
    return problems, hashes, compiler
