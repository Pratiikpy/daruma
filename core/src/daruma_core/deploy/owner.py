"""``python -m daruma_core.deploy.owner``: the owner's steps on a deployed vault (``contracts/script/Owner.s.sol``),
each sent with the owner's key in forge's environment only and read back from the chain afterwards.

    appoint AGENT [--days 30] [--budget 100]   queue the agent (it applies after the vault's loosening delay)
    apply-agent                               apply the queued agent
    fund HSK                                  wrap HSK, buy USDT through the WHSK pool quoting most, deposit it
    gas ADDRESS HSK                           send HSK for an operator key's fees

The vault and the network come from the deployment's manifest. A step's result is printed as read from the chain.
"""

from __future__ import annotations

import argparse
import re
import sys
from decimal import Decimal
from pathlib import Path

from eth_abi.abi import decode
from eth_hash.auto import keccak

from daruma_core.chain.reader import Rpc, call_view
from daruma_core.deploy.__main__ import REPO, _key_file
from daruma_core.deploy.tool import KEY, NETWORKS, DeployError, Manifest, Settings, forge, rpc_for

WEI = 10**18


def _settings(manifest: Path, key: str, address: str, rpc: str | None) -> tuple[Settings, Manifest]:
    m = Manifest.load(manifest)
    if "contracts" not in m.data:
        raise DeployError(f"{manifest} records no deployment")
    net = NETWORKS[int(m.data["chainId"])]
    st = Settings(network=net, rpc_url=rpc or net.rpc, contracts_dir=REPO / "contracts", manifest_path=manifest,
                  guardian=m.data["guardian"], keeper=m.data["keeper"], deployer=address, key=key)  # fmt: skip
    if not KEY.match(key):
        raise DeployError("the key is not 64 hex characters")
    signer = re.search(r"signer (0x[0-9a-fA-F]{40})", forge(st, ["script", "script/Whoami.s.sol"]))
    if signer is None or signer.group(1).lower() != address.lower():
        raise DeployError(f"the key signs for {signer.group(1) if signer else 'nothing'}, not {address}")
    if address.lower() != str(m.data["deployer"]).lower():
        raise DeployError(f"{address} is not the owner the manifest records ({m.data['deployer']})")
    return st, m


AGENT_QUEUED = "0x" + keccak(b"AgentQueued(address,uint64,uint128,uint64)").hex()


def _queued_agent(rpc: Rpc, vault: str) -> tuple[str, int, int, int]:
    """The vault's latest ``AgentQueued`` event: the agent, its term's end, its budget and when it applies."""
    head = int(rpc.request("eth_blockNumber", []), 16)
    query = {"address": vault, "topics": [AGENT_QUEUED], "fromBlock": hex(max(0, head - 500)), "toBlock": "latest"}
    logs = rpc.request("eth_getLogs", [query])
    if not logs:
        raise DeployError("no AgentQueued event in the last 500 blocks")
    last = logs[-1]
    expiry, budget, at = decode(["uint64", "uint128", "uint64"], bytes.fromhex(last["data"][2:]))
    return "0x" + last["topics"][1][-40:], int(expiry), int(budget), int(at)


def _units(chain: int, amount: str) -> int:
    decimals = {177: 6, 133: 18}[chain]
    return int(Decimal(amount) * 10**decimals)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.deploy.owner", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--key-file", type=Path, required=True)
    ap.add_argument("--key-var", required=True)
    ap.add_argument("--address-var", required=True)
    ap.add_argument("--rpc")
    sub = ap.add_subparsers(dest="step", required=True)
    p = sub.add_parser("appoint")
    p.add_argument("agent")
    p.add_argument("--days", type=int, default=30)
    p.add_argument("--budget", default="100", help="the agent's total notional for its term, in USDT")
    sub.add_parser("apply-agent")
    p = sub.add_parser("fund")
    p.add_argument("hsk", help="HSK to wrap and sell for USDT, which is deposited")
    p = sub.add_parser("gas")
    p.add_argument("to")
    p.add_argument("hsk")
    a = ap.parse_args(argv)
    keys = _key_file(a.key_file)
    try:
        st, m = _settings(a.manifest.resolve(), keys[a.key_var], keys[a.address_var], a.rpc)
        vault = m.data["contracts"]["vault"]
        chain = st.network.chain_id
        rpc = rpc_for(st)
        if a.step == "appoint":
            forge(st, ["script", "script/Owner.s.sol", "--sig", "appoint(address,address,uint256,uint128)", vault,
                       a.agent, str(a.days), str(_units(chain, a.budget)), "--broadcast"])  # fmt: skip
            agent, expiry, budget, at = _queued_agent(rpc, vault)
            print(f"agent {agent} queued to {expiry} with a budget of {budget}; applies from {at}")
        elif a.step == "apply-agent":
            forge(st, ["script", "script/Owner.s.sol", "--sig", "applyAgent(address)", vault, "--broadcast"])
            (agent,) = call_view(rpc, vault, "agent", (), ("address",), (), "latest")
            print(f"agent {agent}")
        elif a.step == "fund":
            # the script buys through whichever WHSK/USDT pool quotes the most now (F9b)
            forge(st, ["script", "script/Owner.s.sol", "--sig", "fund(address,uint256)", vault,
                       str(int(Decimal(a.hsk) * WEI)), "--broadcast", "--slow"])  # fmt: skip
            (nav,) = call_view(rpc, vault, "nav", (), ("uint256",), (), "latest")
            print(f"the vault holds {nav} in USDT units")
        else:
            forge(st, ["script", "script/Owner.s.sol", "--sig", "gas(address,uint256)", a.to,
                       str(int(Decimal(a.hsk) * WEI)), "--broadcast"])  # fmt: skip
            bal = int(rpc.request("eth_getBalance", [a.to, "latest"]), 16)
            print(f"{a.to} holds {bal / WEI} HSK")
    except DeployError as error:
        print(f"stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
