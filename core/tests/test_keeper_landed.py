"""The keeper sends a call once while the engine carries it, and again once it has landed (X8a's finding): a reference
refreshed at the same tick for a trade about to read it is a new write, even while the first is not yet final."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from daruma_core.costs import fee_ceiling_wei
from daruma_core.keeper.duties import Action
from daruma_core.keeper.runner import Keeper
from daruma_core.kernel.approval import Approval, Signer
from daruma_core.ledger.chain import Ledger
from daruma_core.ledger.chain import Signer as LedgerSigner

VAULT = "0x0000000000000000000000000000000000000Aa1"
REFRESH = Action({"kind": "refUpdate", "pool": "0x00000000000000000000000000000000000000B0", "tick": -43537}, "why")


class Engine:
    """The keeper's engine: idempotent by approval id, as the gateway is."""

    def __init__(self) -> None:
        self.by_approval: dict[str, str] = {}
        self.approvals: list[Approval] = []
        self.states: dict[str, str] = {}

    def submit(self, a: Approval) -> dict[str, Any]:
        self.approvals.append(a)
        intent = self.by_approval.setdefault(a.approval_id, f"0x{len(self.by_approval):064x}")
        self.states.setdefault(intent, "PENDING")
        return {"intentId": intent, "state": self.states[intent]}

    def state(self, intent: str) -> str:
        return self.states[intent]


class Blocks:
    """The one read the keeper makes here: a block's base fee, to size an approval's fee ceiling (F12)."""

    BASE_FEE = 500 * 10**9

    def request(self, method: str, params: list[Any]) -> dict[str, str]:
        assert method == "eth_getBlockByHash"
        return {"baseFeePerGas": hex(self.BASE_FEE)}


def _keeper(tmp_path: Path) -> tuple[Keeper, Engine]:
    ledger = Ledger(tmp_path, LedgerSigner(b"s" * 32))
    ledger.genesis(chain_id=133, vault=VAULT, book=VAULT, policy_hash="0" * 64)
    engine = Engine()
    k = Keeper(rpc=Blocks(), gateway=engine, ledger=ledger, signer=Signer(133, VAULT, VAULT), approval_key=b"k" * 32,  # type: ignore[arg-type]
               vault=VAULT)  # fmt: skip
    return k, engine


def test_a_call_carried_is_sent_once(tmp_path: Path) -> None:
    k, engine = _keeper(tmp_path)
    k._submit(REFRESH, 1_000, "0xb1")
    k._submit(REFRESH, 1_001, "0xb2")
    assert len(engine.by_approval) == 1 and len(k.in_flight) == 1
    # the approval's fee ceiling is sized for a reference update at the block's base fee, not a fixed 0.1 HSK
    (approval,) = engine.approvals
    assert approval.fee_ceiling_wei == fee_ceiling_wei("refUpdate", Blocks.BASE_FEE)


def test_the_same_call_after_it_landed_is_a_new_write(tmp_path: Path) -> None:
    k, engine = _keeper(tmp_path)
    k._submit(REFRESH, 1_000, "0xb1")
    (first,) = k.in_flight.values()
    engine.states[first] = "INCLUDED"
    k._settle_in_flight("0xb3", 1_010)
    assert k.in_flight == {} and list(k.landed.values()) == [first]
    k._submit(REFRESH, 1_012, "0xb4")
    assert len(engine.by_approval) == 2, "a new approval, so the engine sends a new transaction"
    (second,) = k.in_flight.values()
    assert second != first
    # the first is still followed to its final state, for the record
    engine.states[first] = "FINAL"
    engine.states[second] = "FINAL"
    k._settle_in_flight("0xb5", 2_000)
    assert k.in_flight == {} and k.landed == {}
    k.ledger.close()
