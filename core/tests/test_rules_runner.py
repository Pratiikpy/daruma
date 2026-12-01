"""HUMAN 14: the agent's pass over the owner's rules, against a stand-in chain and gateway. Which rule waits and why,
one fill a cycle, a fill sized down to the vault's own cap, and nothing sent while the pool is past the owner's price.
The real path (vault, engine, chain) is covered by the gateway's fork test and the testnet run."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from eth_abi.abi import encode

from daruma_core.chain.reader import Reverted, selector
from daruma_core.kernel.approval import Signer
from daruma_core.rules import runner
from daruma_core.rules.runner import PLAN, RULE, TRADE_TOO_LARGE, rules_once

VAULT = "0x" + "11" * 20
AGENT = "0x" + "22" * 20
POOL = "0x" + "33" * 20
QUOTE = "0x" + "44" * 20
ASSET = "0x" + "55" * 20
NOW = 1_800_000_000


def rule(salt: int, **over: Any) -> dict[str, Any]:
    r = {"pool": POOL, "buy": True, "limitTick": -42_000, "total": "30", "maxPerFill": "10", "minInterval": 600,
         "expiry": str(NOW + 86_400), "salt": str(salt)}  # fmt: skip
    r.update(over)
    return r


def row(salt: int, *, filled: int = 0, last: int = 0, cancelled: bool = False, **over: Any) -> dict[str, Any]:
    r = rule(salt, **over)
    return {"ruleId": f"0x{salt:064x}", "rule": r, "signature": "0x" + "ab" * 65, "text": "buy",
            "filled": str(filled), "lastFill": str(last), "cancelled": cancelled,
            "remaining": str(int(r["total"]) - filled)}  # fmt: skip


class Chain:
    """Answers the calls the runner makes; the vault caps a fill at `cap` and floors it at `floor`, the pool pays
    `pays` for whatever goes in."""

    def __init__(self, cap: int, floor: int, pays: int, depth: int | None = None) -> None:
        """`floor` and `pays` are for 10 in and scale with it; above `depth` in, the pool pays nothing more."""
        self.cap, self.floor, self.pays, self.depth = cap, floor, pays, depth
        self.quoted: list[int] = []
        self.planned: list[int] = []

    def request(self, method: str, params: list[Any]) -> Any:
        if method == "eth_getBlockByNumber":
            return {"hash": "0x" + "99" * 32, "timestamp": hex(NOW)}
        assert method == "eth_call"
        data = bytes.fromhex(params[0]["data"][2:])
        if data[:4] == selector("checkRuleFill", (RULE, "uint256", "uint256", "uint64")):
            assert params[0]["from"] == AGENT, "the vault's plan is asked as the agent"
            from eth_abi.abi import decode

            _, amount, _, _ = decode([RULE, "uint256", "uint256", "uint64"], data[4:])
            self.planned.append(int(amount))
            if amount > self.cap:
                raise Reverted("0x" + (TRADE_TOO_LARGE + encode(["uint256", "uint256"], [amount, self.cap])).hex())
            plan = (QUOTE, ASSET, 500, -42_000, 0, amount, self.floor * int(amount) // 10, b"\0" * 32)
            return "0x" + encode([f"({','.join(PLAN)})"], [plan]).hex()
        # the quoter: (amountOut, sqrtPriceAfter, ticksCrossed, gas)
        from eth_abi.abi import decode as dec

        ((_, _, amount_in, _, _),) = dec(["(address,address,uint256,uint24,uint160)"], data[4:])
        self.quoted.append(int(amount_in))
        within = amount_in if self.depth is None else min(amount_in, self.depth)
        pays = self.pays * int(within) // 10
        return "0x" + encode(["uint256", "uint160", "uint32", "uint256"], [pays, 1, 0, 100_000]).hex()

    def call(self, to: str, data: bytes, block: Any) -> bytes:
        if data[:4] == selector("QUOTE", ()):
            return encode(["address"], [QUOTE])
        if data[:4] == selector("fee", ()):
            return encode(["uint24"], [500])
        if data[:4] == selector("slot0", ()):
            return encode(["uint160"], [2**96])
        return encode(["address"], [ASSET]) + b"\0" * 32 * 6  # pools(pool): the asset first


class Gateway:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    def _call(self, method: str, path: str, body: Any, key: Any = None) -> dict[str, Any]:
        assert (method, path) == ("GET", "/v1/rules")
        return {"rules": self.rows}


class Ledger:
    def __init__(self) -> None:
        self.entries: list[tuple[str, dict[str, Any]]] = []

    def count(self) -> int:
        return len(self.entries)

    def kind_of(self, i: int) -> str:
        return self.entries[i][0]

    def body_of(self, i: int) -> dict[str, Any]:
        return self.entries[i][1]

    def append(self, kind: str, body: dict[str, Any]) -> Any:
        self.entries.append((kind, body))
        return SimpleNamespace(seq=len(self.entries) - 1)


class Rec:
    def __init__(self) -> None:
        self.ledger = Ledger()

    def approval(self, a: Any, ruling_seq: int) -> Any:
        # as the real recorder: the authority entry must be the rule this approval names
        kind, body = self.ledger.entries[ruling_seq]
        assert kind == "rule" and body["ruleId"] == a.ruling_id
        return self.ledger.append("approval", {"approvalId": a.approval_id, "ruling": ruling_seq})


def run(rows: list[dict[str, Any]], chain: Chain) -> tuple[list[runner.Outcome], list[Any], Rec]:
    sent: list[Any] = []
    rec = Rec()

    def send(a: Any) -> str:
        sent.append(a)
        return "0xtx"

    out = rules_once(chain, 133, VAULT, AGENT, rec, bytes(32), Signer(133, VAULT, AGENT), 10**15,  # type: ignore[arg-type]
                     Gateway(rows), send, now=NOW)  # fmt: skip
    return out, sent, rec


def test_each_rule_says_why_it_waits_and_one_fill_goes_per_cycle() -> None:
    rows = [
        row(1, cancelled=True),
        row(2, expiry=str(NOW - 1)),
        row(3, filled=30),
        row(4, filled=10, last=NOW - 60),
        row(5),
        row(6),
    ]
    out, sent, rec = run(rows, Chain(cap=100, floor=7, pays=9))
    why = [o.why for o in out]
    assert why[0].startswith("cancelled")
    assert why[1] == "past its end date"
    assert why[2] == "filled to its total"
    assert why[3] == f"the next fill may go from {NOW - 60 + 600}"
    assert out[4].sent and out[4].terms is not None
    assert why[5] == "one fill per cycle: next cycle"
    assert len(sent) == 1
    t = sent[0].terms
    assert (t["kind"], t["amountIn"], t["minOut"]) == ("ruleFill", 10, 7), "the rule's most per fill, the vault's floor"
    # the rule itself is recorded before its first fill, once
    # and the approval, pointing at the rule, before it is sent
    assert [k for k, _ in rec.ledger.entries] == ["rule", "approval"]
    assert rec.ledger.entries[1][1]["ruling"] == 0
    assert rec.ledger.entries[0][1]["ruleId"] == f"0x{5:064x}"


def test_a_fill_is_sized_down_to_the_vaults_own_cap() -> None:
    chain = Chain(cap=4, floor=3, pays=9)
    out, sent, _ = run([row(7)], chain)
    assert chain.planned == [10, 4], "asked at the rule's size, then at the vault's cap"
    assert sent[0].terms["amountIn"] == 4 and out[0].sent


def test_nothing_is_sent_while_the_pool_is_past_the_owners_price() -> None:
    # every piece pays 6 for each 7 the owner's price asks: halving cannot help, the rule waits
    out, sent, rec = run([row(8)], Chain(cap=100, floor=7_000, pays=6_000))
    assert not sent and not out[0].sent
    assert "short of the owner's price" in out[0].why
    assert rec.ledger.entries == [], "a rule is recorded when it is first acted on, not before"


def test_a_thin_pool_fills_the_largest_piece_that_keeps_the_owners_price() -> None:
    """Testnet, 2026-12-01: a 2 USDT buy walked the thin pool past the owner's price, a smaller one did not."""
    chain = Chain(cap=100, floor=7, pays=9, depth=3)  # the pool pays in proportion only up to 3 in
    out, sent, _ = run([row(9)], chain)
    assert chain.quoted == [10, 5, 2], "the full fill, its half, its quarter"
    assert sent and sent[0].terms["amountIn"] == 2
    assert sent[0].terms["minOut"] == 7 * 2 // 10, "the vault's own floor for the piece"
    assert out[0].sent


def test_the_record_takes_a_rule_fills_approval_only_against_the_rule_it_names(tmp_path: Any) -> None:
    """A rule fill's authority is the owner's signed rule: its approval points at the rule's entry, as an agent trade's
    points at its ruling, so the bridge can carry the fill (found on testnet, 2026-12-01: the close step refused it)."""
    import pytest

    from daruma_core.kernel.approval import approve
    from daruma_core.ledger.chain import Ledger
    from daruma_core.ledger.chain import Signer as LedgerSigner
    from daruma_core.ledger.recorder import Recorder, RecordError

    ledger = Ledger(tmp_path / "record", LedgerSigner(bytes(range(32))))
    ledger.genesis(chain_id=133, vault=VAULT, book="0x" + "66" * 20, policy_hash="ab" * 32)
    rid = f"0x{5:064x}"
    rule_seq = ledger.append("rule", {"ruleId": rid, "rule": runner.terms_rule(rule(5)), "signature": "0x",
                                      "text": "buy", "chainId": 133}).seq  # fmt: skip
    terms = {"kind": "ruleFill", "rule": runner.terms_rule(rule(5)), "signature": "0x" + "ab" * 65, "amountIn": 10,
             "minOut": 7, "deadline": NOW + 100}  # fmt: skip
    rec = Recorder(ledger)
    ok = rec.approval(approve(terms, Signer(133, VAULT, AGENT), 10**15, NOW + 100, bytes(32), rid), rule_seq)
    assert ok.kind == "approval" and int(ok.body["ruling"]) == rule_seq
    with pytest.raises(RecordError):
        rec.approval(approve(terms, Signer(133, VAULT, AGENT), 10**15, NOW + 100, bytes(32), f"0x{6:064x}"), rule_seq)
    ledger.close()
