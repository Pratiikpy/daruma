"""``python -m daruma_core.spine``: one decision through the real path, resumable (``run.py``).

The vault, book, feed, keeper and first pool come from the deployment's manifest; the agent is the one the vault names.
The keys are read from files and never printed: the kernel's approval key (the gateway's ``GATEWAY_APPROVAL_KEY_FILE``),
the keeper's approval key, the gateway's token and the record's signing seed. The plan's figures are the operator's,
and every one of them is written into the record with the decision.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass, replace
from decimal import Decimal
from pathlib import Path

from daruma_core.arbitrage.run import once as arbitrage_once
from daruma_core.chain.reader import ChainError, Rpc, call_view
from daruma_core.decision.forecast import History
from daruma_core.deploy.__main__ import _key_file
from daruma_core.deploy.tool import NETWORKS, Manifest
from daruma_core.hashing import content_hash
from daruma_core.keeper.runner import GatewayClient, GatewayError, Keeper
from daruma_core.kernel.approval import Signer as ApprovalSigner
from daruma_core.kernel.types import Policy
from daruma_core.ledger.chain import Ledger, Signer
from daruma_core.ledger.recorder import Recorder
from daruma_core.spine.facts import Proposer
from daruma_core.spine.run import Plan, Spine, SpineError


def _secret(path: Path, name: str) -> str:
    values = _key_file(path)
    if name not in values:
        raise SystemExit(f"{path} does not hold {name}")
    return values[name]


def _ledger(directory: Path, seed: bytes, chain_id: int, vault: str, book: str) -> Ledger:
    lg = Ledger(directory, Signer(seed))
    if lg.count() == 0:
        # the record commits at its start to the limits the kernel holds itself to, beside the vault's own
        lg.genesis(chain_id=chain_id, vault=vault, book=book, policy_hash=content_hash(asdict(Policy())))
    return lg


def parser(prog: str = "python -m daruma_core.spine", doc: str | None = __doc__) -> argparse.ArgumentParser:
    """The spine's options, shared by the agent's loop (``daruma_core.agent``) so the two read one configuration."""
    ap = argparse.ArgumentParser(prog=prog, description=doc)
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--rpc", help="a node other than the network's public one")
    ap.add_argument("--gateway", default="http://127.0.0.1:15888")
    ap.add_argument("--token-file", type=Path, required=True)
    ap.add_argument("--approval-key-file", type=Path, required=True)
    ap.add_argument("--keeper-approval-key-file", type=Path, required=True)
    ap.add_argument("--ledger-seed-file", type=Path, required=True)
    ap.add_argument("--record", type=Path, required=True, help="the record's directory (the keeper's sits beside it)")
    ap.add_argument("--amount", default="mandate",
                    help="USDT the buy may spend at most; 'mandate' (the default) asks for the owner's per-trade "
                         "limit, read from the vault at each decision, and the kernel narrows it")  # fmt: skip
    ap.add_argument("--odds", choices=("history", "fixed"), default="history",
                    help="measure each decision's odds from the pool's history (the default), or state --prob-bps "
                         "(a fork or a test)")  # fmt: skip
    ap.add_argument("--prob-bps", type=int, default=6000, help="the odds stated with --odds fixed")
    ap.add_argument("--edge-bps", type=int, default=100)
    ap.add_argument("--horizon-s", type=int, default=3600)
    ap.add_argument("--baseline-bps", type=int, default=3000, help="the asset weight the proposer's rules hold")
    ap.add_argument("--tilt-bps", type=int, default=0)
    ap.add_argument("--payoff", default="1.5", help="the claim's gain over its loss")
    ap.add_argument(
        "--text", default="Spine test on testnet: a small buy to prove the path end to end. Not a forecast."
    )
    ap.add_argument("--arb-executor", help="the vault's ArbExecutor; the manifest's contracts.arb when it names one")
    ap.add_argument("--arb-only", action="store_true", help="one arbitrage pass, without the decision's steps")
    return ap


@dataclass
class Assembly:
    """Everything a spine run, or the agent's loop, works with: built from one set of options."""

    rpc: Rpc
    chain: int
    vault: str
    book: str
    agent: str
    token: str
    record: Ledger
    keeper_record: Ledger
    plan: Plan
    keeper: Keeper
    keeper_gw: GatewayClient
    agent_gw: GatewayClient
    approval_key: bytes
    book_block: int
    executor: str | None
    spine: Spine

    def spine_at(self, state_path: Path, plan: Plan | None = None) -> Spine:
        """A spine for one decision, its state kept at ``state_path``."""
        return replace(self.spine, state_path=state_path, plan=plan or self.plan)

    def close(self) -> None:
        self.record.close()
        self.keeper_record.close()


def assemble(a: argparse.Namespace) -> Assembly:
    m = Manifest.load(a.manifest).data
    chain = int(m["chainId"])
    net = NETWORKS[chain]
    rpc = Rpc(a.rpc or net.rpc, timeout_s=60)
    vault, book, pool = m["contracts"]["vault"], m["contracts"]["book"], next(iter(m["pools"]))
    (agent,) = call_view(rpc, vault, "agent", (), ("address",), (), "latest")
    token = _secret(a.token_file, "GATEWAY_TOKEN")
    seed = bytes.fromhex(_secret(a.ledger_seed_file, "LEDGER_SEED"))
    record = _ledger(a.record, seed, chain, vault, book)
    keeper_record = _ledger(a.record.parent / f"{a.record.name}-keeper", seed, chain, vault, book)
    decimals = {177: 6, 133: 18}[chain]
    amount = None if a.amount == "mandate" else int(Decimal(a.amount) * 10**decimals)
    plan = Plan(pool=pool, amount_in=amount, prob_bps=a.prob_bps, edge_bps=a.edge_bps,
                horizon_s=a.horizon_s, text=a.text,
                proposer=Proposer(a.baseline_bps, a.tilt_bps, Decimal(a.payoff)))  # fmt: skip
    keeper_gw = GatewayClient(a.gateway, token, prefix="/v1/keeper")
    keeper_key = bytes.fromhex(_secret(a.keeper_approval_key_file, "APPROVAL_KEY"))
    keeper = Keeper(rpc=rpc, gateway=keeper_gw, ledger=keeper_record, signer=ApprovalSigner(chain, vault, m["keeper"]),
                    approval_key=keeper_key, vault=vault)  # fmt: skip
    book_block = min(int(t["block"]) for t in m["transactions"])
    # the pool's sampled history, kept beside the record so each decision reads only the points it lacks
    history = None if a.odds == "fixed" else History(rpc, pool, a.record.parent / f"{a.record.name}-history.json")
    spine = Spine(rpc=rpc, chain_id=chain, vault=vault, book=book, agent=str(agent),
                  agent_gateway=GatewayClient(a.gateway, token, prefix="/v1"), keeper=keeper, keeper_gateway=keeper_gw,
                  ledger=record, approval_key=bytes.fromhex(_secret(a.approval_key_file, "APPROVAL_KEY")), plan=plan,
                  state_path=a.record / "spine.json", book_block=book_block, history=history)  # fmt: skip
    executor = a.arb_executor or m["contracts"].get("arb")
    return Assembly(rpc=rpc, chain=chain, vault=vault, book=book, agent=str(agent), token=token, record=record,
                    keeper_record=keeper_record, plan=plan, keeper=keeper, keeper_gw=keeper_gw,
                    agent_gw=spine.agent_gateway, approval_key=spine.approval_key, book_block=book_block,
                    executor=executor, spine=spine)  # fmt: skip


def main(argv: list[str] | None = None) -> int:
    a = parser().parse_args(argv)
    x = assemble(a)
    rpc, chain, vault, agent, record, spine, executor = x.rpc, x.chain, x.vault, x.agent, x.record, x.spine, x.executor
    arb_failed = False
    try:
        if executor:
            # each cycle weighs the best arbitrage first: it spends nothing of the vault's and settles in one block.
            # Whatever it meets, the cycle goes on to its heartbeat and decision (review M1): a missed heartbeat
            # would let the vault's dead-man switch close positions over an optional trade.
            try:
                arb = arbitrage_once(rpc, chain, vault, executor, agent, Recorder(record), x.approval_key, x.agent_gw)
                print(json.dumps({"arbitrage": arb.summary()}))
            except Exception as error:
                arb_failed = True
                print(json.dumps({"arbitrage failed": f"{type(error).__name__}: {error}"}), file=sys.stderr)
        step = "arbitrage only" if a.arb_only else spine.run()
    except (SpineError, GatewayError, ChainError) as error:
        print(f"stopped: {error}", file=sys.stderr)
        return 1
    finally:
        x.close()
    print(step)
    return 1 if a.arb_only and arb_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
