"""The kernel's ruling on an arbitrage (AR4): every gate refuses on its own fault and only on it, the edge gate's margin
is exact at its boundary, a failed arbitrage starts a cooldown, the record carries a failure the next ruling reads,
and a ruling is a pure function of its facts and policy (so the replay can rebuild it byte for byte)."""

from __future__ import annotations

import dataclasses
from pathlib import Path

import pytest

from daruma_core.hashing import canonical_json
from daruma_core.kernel.approval import Approval, ApprovalError, Signer, approve, approve_arb
from daruma_core.kernel.arb import ArbFacts, ArbPlan, ArbPolicy, ArbRuling, arb_terms, rule_arb
from daruma_core.ledger.chain import Ledger
from daruma_core.ledger.chain import Signer as LedgerSigner
from daruma_core.ledger.recorder import Recorder, RecordError
from daruma_core.ledger.replay import replay_directory

AGENT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
NOW = 1_800_000_000
PLAN = ArbPlan(
    asset="0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
    buy_kind=1, buy_pool="0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4",
    buy_factory="0x09ee9ecc6e2b458508e05da7f90e324ae54620d2",
    sell_kind=2, sell_pool="0x340bdfc78724b3c4e28385462d9a36d469ad047b",
    sell_factory="0x40d7C438Cc61D97597284994379166Ad571c27c4",
    amount_in=12_825_650, asset_amount=10**18, amount_back=19_872_580, gross=7_046_930,
)  # fmt: skip
FACTS = ArbFacts(
    chain_id=177, vault="0xF32D39ff9f6Aa7a7A64d7a4F00a54826Ef791a55",
    executor="0xD42912755319665397FF090fBB63B1a31aE87Cee", agent=AGENT, block=30_751_017, block_time=NOW - 2,
    now=NOW, paused=False, entries_paused=False, agent_key=AGENT.lower(), agent_expiry=NOW + 86_400,
    mandate_expiry=NOW + 86_400, asset_listed=True, simulated=True, simulation_note="estimates at 232912 gas",
    gas_units=232_912, gas_price_wei=10**8, gas_quote=10_000, last_revert_at=0, plan=PLAN,
)  # fmt: skip


def refused(f: ArbFacts, policy: ArbPolicy | None = None) -> list[str]:
    return [v.name for v in rule_arb(f, policy).verdicts if not v.passed]


def test_a_sound_arbitrage_passes_every_gate() -> None:
    r = rule_arb(FACTS)
    assert r.approved and r.binding == "every gate passes"
    assert [v.gate for v in r.verdicts] == [1, 2, 3, 4, 5, 6, 7]
    assert r.net == PLAN.gross - FACTS.gas_quote


@pytest.mark.parametrize(
    ("change", "gate"),
    [
        ({"paused": True}, "halt"),
        ({"entries_paused": True}, "halt"),
        ({"agent_key": "0x0000000000000000000000000000000000000001"}, "authority"),
        ({"agent_expiry": NOW - 1}, "authority"),
        ({"mandate_expiry": NOW - 1}, "authority"),
        ({"block_time": NOW - 31}, "freshness"),
        ({"block_time": NOW + 5}, "freshness"),
        ({"asset_listed": False}, "venues"),
        ({"executor": ""}, "venues"),
        ({"plan": dataclasses.replace(PLAN, sell_pool=PLAN.buy_pool)}, "venues"),
        ({"simulated": False, "simulation_note": "reverts"}, "simulation"),
        ({"gas_quote": PLAN.gross}, "edge"),
        ({"plan": dataclasses.replace(PLAN, gross=0)}, "edge"),
        # a gas price that rounds to nothing is never free gas (found in paper mode, F1)
        ({"gas_quote": 0}, "edge"),
        ({"last_revert_at": NOW - 599}, "cooldown"),
    ],
)
def test_each_gate_refuses_on_its_own_fault_and_only_it(change: dict[str, object], gate: str) -> None:
    f = dataclasses.replace(FACTS, **change)  # type: ignore[arg-type]
    r = rule_arb(f)
    assert not r.approved
    assert refused(f) == [gate]
    assert r.binding.startswith(f"gate {next(v.gate for v in r.verdicts if v.name == gate)} {gate}")


def test_the_edge_needs_gas_plus_half_again_exactly() -> None:
    gas = 10_000

    def at(gross: int) -> ArbRuling:
        return rule_arb(dataclasses.replace(FACTS, gas_quote=gas, plan=dataclasses.replace(PLAN, gross=gross)))

    assert not at(15_000).approved
    assert at(15_001).approved
    assert rule_arb(dataclasses.replace(FACTS, gas_quote=gas, plan=dataclasses.replace(PLAN, gross=15_001)),
                    ArbPolicy(gas_margin_bps=10_000)).approved is False  # fmt: skip


def test_the_cooldown_ends_on_time() -> None:
    assert refused(dataclasses.replace(FACTS, last_revert_at=NOW - 599)) == ["cooldown"]
    assert rule_arb(dataclasses.replace(FACTS, last_revert_at=NOW - 600)).approved
    assert refused(dataclasses.replace(FACTS, last_revert_at=NOW - 60), ArbPolicy(revert_cooldown_s=30)) == []


def test_several_faults_are_all_reported_and_the_first_binds() -> None:
    f = dataclasses.replace(FACTS, paused=True, simulated=False, gas_quote=PLAN.gross)
    r = rule_arb(f)
    assert refused(f) == ["halt", "simulation", "edge"]
    assert r.binding.startswith("gate 1 halt")


def test_a_ruling_is_a_pure_function_of_facts_and_policy() -> None:
    a, b = rule_arb(FACTS), rule_arb(dataclasses.replace(FACTS))
    assert canonical_json(a.plain()) == canonical_json(b.plain())
    assert rule_arb(FACTS, ArbPolicy(max_age_s=1)).ruling_id != a.ruling_id
    assert a.plain()["feeCeilingWei"] == a.fee_ceiling_wei
    assert rule_arb(dataclasses.replace(FACTS, gas_price_wei=FACTS.gas_price_wei + 1)).ruling_id != a.ruling_id


def test_the_terms_send_the_exact_expected_profit_as_the_floor() -> None:
    terms = arb_terms(FACTS, NOW + 60)
    assert terms["kind"] == "arb"
    assert terms["arb"]["minProfit"] == PLAN.gross
    assert terms["arb"]["amountIn"] == PLAN.amount_in
    assert terms["arb"]["buy"] == {"kind": 1, "pool": PLAN.buy_pool}


def _approval(facts: ArbFacts = FACTS) -> Approval:
    return approve_arb(rule_arb(facts), facts, facts.block_time + 60, b"k" * 32)


def _ledger(tmp_path: Path) -> tuple[Ledger, Recorder]:
    ledger = Ledger(tmp_path, LedgerSigner(b"s" * 32))
    ledger.genesis(chain_id=177, vault=FACTS.vault, book=FACTS.vault, policy_hash="0" * 64)
    return ledger, Recorder(ledger)


def test_the_fee_ceiling_is_the_profit_in_wei_less_the_margin_and_capped() -> None:
    # 10,000 quote units of gas cost 232,912 gas at 1e8 wei: the profit's worth in wei, divided by 1.5
    expected = PLAN.gross * 232_912 * 10**8 * 10_000 // (10_000 * 15_000)
    assert expected < 10**17
    assert rule_arb(FACTS).fee_ceiling_wei == expected
    assert rule_arb(dataclasses.replace(FACTS, gas_quote=1)).fee_ceiling_wei == 10**17
    assert rule_arb(dataclasses.replace(FACTS, gas_quote=0)).fee_ceiling_wei == 1
    assert _approval().fee_ceiling_wei == expected


def test_the_minter_signs_only_an_approved_ruling_on_its_own_facts() -> None:
    ruling = rule_arb(FACTS)
    with pytest.raises(ApprovalError, match="other facts"):
        approve_arb(ruling, dataclasses.replace(FACTS, gas_quote=999), NOW + 60, b"k" * 32)
    refused_facts = dataclasses.replace(FACTS, paused=True)
    with pytest.raises(ApprovalError, match="refused"):
        approve_arb(rule_arb(refused_facts), refused_facts, NOW + 60, b"k" * 32)
    with pytest.raises(ApprovalError, match="reproduce"):
        approve_arb(dataclasses.replace(ruling, ruling_id="0" * 64), FACTS, NOW + 60, b"k" * 32)
    with pytest.raises(ApprovalError, match="deadline"):
        approve_arb(ruling, FACTS, FACTS.block_time + 121, b"k" * 32)
    with pytest.raises(ApprovalError, match="deadline"):
        approve_arb(ruling, FACTS, FACTS.block_time, b"k" * 32)
    a = approve_arb(ruling, FACTS, FACTS.block_time + 60, b"k" * 32)
    assert a.terms == arb_terms(FACTS, FACTS.block_time + 60)
    assert a.ruling_id == ruling.ruling_id


def _approval_entry(rec: Recorder, ruling_seq: int, a: Approval) -> None:
    rec.ledger.append("approval", {"approvalId": a.approval_id, "ruling": ruling_seq, "rulingId": a.ruling_id,
                                   "signer": a.signer, "terms": a.terms, "feeCeilingWei": a.fee_ceiling_wei,
                                   "deadlineUnix": a.deadline_unix})  # fmt: skip


def test_the_replay_refuses_an_approval_for_a_refused_plan(tmp_path: Path) -> None:
    ledger, rec = _ledger(tmp_path)
    bad = dataclasses.replace(FACTS, paused=True)
    r = rule_arb(bad)
    seq = rec.arb_ruling(r, rec.arb_facts(bad).seq).seq
    forged = approve(arb_terms(bad, NOW + 60), Signer(177, FACTS.vault, AGENT), 10**17, NOW + 60, b"k" * 32,
                     r.ruling_id)  # fmt: skip
    _approval_entry(rec, seq, forged)
    ledger.close()
    report = replay_directory(tmp_path)
    assert report.approvals == 1
    assert [d["why"] for d in report.differences] == ["an approval names an arbitrage the kernel refused"]


def test_the_replay_refuses_altered_terms_and_a_raised_fee_ceiling(tmp_path: Path) -> None:
    ledger, rec = _ledger(tmp_path)
    r = rule_arb(FACTS)
    seq = rec.arb_ruling(r, rec.arb_facts(FACTS).seq).seq
    good = _approval()
    terms = arb_terms(FACTS, good.deadline_unix)
    terms["arb"]["minProfit"] = 1
    _approval_entry(rec, seq, dataclasses.replace(good, terms=terms))
    _approval_entry(rec, seq, dataclasses.replace(good, fee_ceiling_wei=10**17))
    rec.approval(good, seq)
    ledger.close()
    report = replay_directory(tmp_path)
    assert report.approvals == 3
    assert [d["why"] for d in report.differences] == [
        "the approval's terms are not the ones its facts give",
        "the approval's fee ceiling is not the one its ruling set",
    ]


def test_the_replay_refuses_a_ruling_under_a_looser_policy(tmp_path: Path) -> None:
    ledger, rec = _ledger(tmp_path)
    loose = rule_arb(dataclasses.replace(FACTS, gas_quote=PLAN.gross), ArbPolicy(gas_margin_bps=0))
    rec.arb_ruling(loose, rec.arb_facts(dataclasses.replace(FACTS, gas_quote=PLAN.gross)).seq)
    ledger.close()
    report = replay_directory(tmp_path)
    why = "the arbitrage was ruled under a policy other than the published one"
    assert [d["why"] for d in report.differences] == [why]


def test_a_failure_in_the_record_starts_the_cooldown_and_the_record_replays(tmp_path: Path) -> None:
    ledger = Ledger(tmp_path, LedgerSigner(b"s" * 32))
    ledger.genesis(chain_id=177, vault=FACTS.vault, book=FACTS.vault, policy_hash="0" * 64)
    rec = Recorder(ledger)
    assert rec.last_arb_failure() == 0
    ruling = rule_arb(FACTS)
    seq = rec.arb_ruling(ruling, rec.arb_facts(FACTS).seq).seq
    approval = rec.approval(_approval(), seq).seq
    rec.arb_failed(intent_id="0x01", state="INCLUDED_REVERTED", reason="NotProfitable", tx_hash="0xab", at=NOW,
                   approval_seq=approval)  # fmt: skip
    assert rec.last_arb_failure() == NOW
    # the next ruling, built from the record, stands down
    nxt = dataclasses.replace(FACTS, now=NOW + 10, block_time=NOW + 9, last_revert_at=rec.last_arb_failure())
    r2 = rule_arb(nxt)
    assert refused(nxt) == ["cooldown"]
    rec.arb_ruling(r2, rec.arb_facts(nxt).seq)
    # a completed one later does not clear the failure's time
    rec.arb_result(intent_id="0x02", tx_hash="0xcd", block_hash="0xef", amount_in=1, asset_amount=1, profit=1,
                   approval_seq=approval)  # fmt: skip
    assert rec.last_arb_failure() == NOW
    ledger.close()
    report = replay_directory(tmp_path)
    assert report.ok, report.differences
    assert report.rulings == 2


def test_an_arbitrage_result_must_name_an_approval(tmp_path: Path) -> None:
    ledger = Ledger(tmp_path, LedgerSigner(b"s" * 32))
    ledger.genesis(chain_id=177, vault=FACTS.vault, book=FACTS.vault, policy_hash="0" * 64)
    rec = Recorder(ledger)
    with pytest.raises(RecordError):
        rec.arb_failed(intent_id="0x", state="REJECTED", reason="", tx_hash=None, at=NOW, approval_seq=0)
    with pytest.raises(RecordError):
        rec.arb_ruling(rule_arb(FACTS), 0)  # entry 0 is the genesis, not the ruling's facts
    ledger.close()


def test_a_tampered_ruling_fails_the_replay(tmp_path: Path) -> None:
    ledger = Ledger(tmp_path, LedgerSigner(b"s" * 32))
    ledger.genesis(chain_id=177, vault=FACTS.vault, book=FACTS.vault, policy_hash="0" * 64)
    rec = Recorder(ledger)
    facts_seq = rec.arb_facts(FACTS).seq
    forged = dataclasses.replace(rule_arb(FACTS), net=10**12)
    rec.arb_ruling(forged, facts_seq)
    ledger.close()
    report = replay_directory(tmp_path)
    assert not report.ok
    assert report.differences[0]["why"] == "the arbitrage's ruling made again differs from the one recorded"


def test_unpriced_gas_is_refused_by_name() -> None:
    r = rule_arb(dataclasses.replace(FACTS, gas_quote=0))
    assert not r.approved
    assert r.binding == "gate 6 edge: the gas is not priced (a price of zero is never free gas)"


# AR6: the engine's worst first fee, measured into the facts, must fit the approval's fee ceiling (testnet X9,
# 2026-12-02: two approved arbitrages were refused by the engine before sending and their nonces spent on cancels).


def test_a_fee_the_ceiling_covers_passes_the_fee_gate() -> None:
    ceiling = rule_arb(FACTS).fee_ceiling_wei
    r = rule_arb(dataclasses.replace(FACTS, fee_cap_wei=ceiling))
    assert r.approved and [v.gate for v in r.verdicts] == [1, 2, 3, 4, 5, 6, 7, 8]
    assert r.verdicts[-1].passed


@pytest.mark.parametrize("over", [1, 10**12])
def test_a_fee_above_the_ceiling_is_refused_by_the_fee_gate_alone(over: int) -> None:
    ceiling = rule_arb(FACTS).fee_ceiling_wei
    f = dataclasses.replace(FACTS, fee_cap_wei=ceiling + over)
    assert refused(f) == ["fee"]
    assert rule_arb(f).binding.startswith("gate 8 fee: the engine may need")


def test_an_unbounded_fee_is_refused() -> None:
    assert refused(dataclasses.replace(FACTS, fee_cap_wei=0)) == ["fee"]


def test_facts_from_before_the_fee_gate_hash_and_rule_as_recorded() -> None:
    """Records written before AR6 carry no fee: they keep their hash and their seven gates, so they still replay."""
    from daruma_core.kernel.arb import arb_facts_from_plain, arb_facts_plain

    plain = arb_facts_plain(FACTS)
    assert "fee_cap_wei" not in plain
    assert arb_facts_from_plain(plain) == FACTS
    assert len(rule_arb(FACTS).verdicts) == 7
    measured = arb_facts_plain(dataclasses.replace(FACTS, fee_cap_wei=5))
    assert measured["fee_cap_wei"] == 5


def test_a_measured_ruling_replays(tmp_path: Path) -> None:
    ledger, rec = _ledger(tmp_path)
    f = dataclasses.replace(FACTS, fee_cap_wei=rule_arb(FACTS).fee_ceiling_wei)
    seq = rec.arb_facts(f).seq
    rec.arb_ruling(rule_arb(f), seq)
    ledger.close()
    report = replay_directory(tmp_path)
    assert report.ok, report.differences
    assert report.rulings == 1


class _FeeRpc:
    def __init__(self, base: int, tip: int) -> None:
        self.base, self.tip = base, tip

    def request(self, method: str, params: list[object]) -> object:
        assert method == "eth_feeHistory" and params[0] == hex(10) and params[2] == [50]
        return {"baseFeePerGas": [hex(1)] * 10 + [hex(self.base)], "reward": [[hex(self.tip)]] * 10}


@pytest.mark.parametrize(
    ("gas", "base", "tip", "engine"),
    [  # from gateway/src/engine/fees.ts: gasLimitFor(gas) * initialFees(base, tip).maxFeePerGas
        (232_912, 500_000_000_000, 0, 295_112_100_106_302_360),
        (40_000, 7, 5_000_000_000, 120_000_001_020_000),
        (300_000, 123_456_789, 3, 93_855_859_500_000),
    ],
)
def test_the_measured_fee_is_the_engines_own(gas: int, base: int, tip: int, engine: int) -> None:
    from daruma_core.arbitrage.run import engine_fee_cap

    assert engine_fee_cap(_FeeRpc(base, tip), gas, 1) == engine  # type: ignore[arg-type]
