"""F10: no price path falls back to the pool's spot price, or skips a check, silently.

Spot is the one price a single swap can move, so a path that quietly takes it when the preferred source is missing
turns an outage into an attack surface. This file fails if any price the core chooses is replaced by spot without a
refusal or an explicit label. It has three parts:

* a **registry** of every core module that reads the pool's spot, each with its verdict, so a new spot reader cannot
  appear without someone writing down why it is safe (and a stale entry fails too);
* a **source guard** for the expression that was the one silent fallback found (``twap or spot``, in any spelling);
* **behaviour tests**, one per place a price or tick is chosen, each taking away the preferred source (missing, stale,
  too young, down, on the wrong chain) and requiring a refusal, or a result that says it is not a world price.

The TypeScript side (gateway quotes, the app's gas, exit and desk figures) is proven in
``app/test/unit/no-spot-fallback.test.ts`` by the same method.
"""

from __future__ import annotations

import dataclasses
import re
from collections.abc import Callable
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from eth_abi.abi import encode

import daruma_core.spine.facts as spine_facts
from daruma_core.arbitrage.run import gas_in_quote
from daruma_core.chain.pricing import value_at_tick
from daruma_core.chain.quote import Quote
from daruma_core.chain.reader import ChainError, KeeperPool, Reverted, mean_tick
from daruma_core.costs import decision_gas_units
from daruma_core.keeper import runner
from daruma_core.keeper.duties import FeedState, Target, reference_duty
from daruma_core.kernel.gates import GATES
from daruma_core.kernel.kernel import facts_hash, rule
from daruma_core.kernel.types import Facts, GateStatus, Policy, Ruling, SimulationStage
from daruma_core.reference import snapshot, testnet, venues
from daruma_core.reference.assets import WorldPool
from daruma_core.reference.fuse import State, fuse
from daruma_core.spine.facts import Proposer, build, hsk_pool
from kbuild import NOW, POOL, TICK, WHSK, facts, holding, pool, proposal, quote_for, vault
from test_reference import FOUR, vb
from test_reference import NOW as REF_NOW

SRC = Path(__file__).resolve().parents[1] / "src" / "daruma_core"

# ------------------------------------------------------------------------------------------------ the registry

PRICE_PATHS: dict[str, str] = {
    "analysis/twin.py": "replays recorded frames; its TWAP comes from the frame and is None when the frame has none",
    "arbitrage/run.py": "gas in quote at the WHSK pool's spot, the only source (nothing is substituted); no pool or a "
    "pair that is not WHSK/quote gives gas 0, which gate 6 refuses as not priced",
    "chain/pricing.py": "ports of the vault's pricing; a stop needs spot and the TWAP to agree, as the vault's does",
    "chain/quote.py": "the quoter's own simulation; spot is only the base the impact is measured from",
    "rules/runner.py": (
        "spot is only the base of the quote's impact; whether a rule fills is the quoter's real amount against the "
        "vault's own floor (`checkRuleFill`), and the vault enforces the owner's price on chain"
    ),
    "chain/reader.py": "reads slot0 as spot, observe as TWAP (None, never spot, when it reverts)",
    "chain/v3.py": "pool maths and the pool read used by the arbitrage and the paper sync",
    "deploy/listing.py": "reads slot0 to list a pool; no decision is made on it",
    "evidence/frames.py": "records slot0 beside the TWAP windows (None when unavailable) as evidence",
    "execution/pool.py": "costs of a recorded frame against the world mid; a missing mid raises",
    "keeper/duties.py": "spot against the reference as an alert only; never a source of the reference",
    "keeper/runner.py": "spot is read for the alert; the target is the fused venues or testnet's labelled average",
    "kernel/gates.py": "gates 3 and 7 refuse on a missing or stale source; spot is checked against TWAP and reference",
    "kernel/kernel.py": "protective exits: spot is compared with the TWAP, it never replaces it",
    "kernel/types.py": "the facts' fields",
    "paper/sync.py": "paper mode only: puts the fork's pool on mainnet's pool price, labelled as paper",
    "reference/testnet.py": "the pool's own hour average on chain 133 only, labelled 'not a world price'",
    "reference/ticks.py": "venue price to tick; the tick never states a price above the venues'",
    "reference/venues.py": "the word 'spot' names the Gate.io spot market",
    "spine/facts.py": "gas valued at the HSK pool's TWAP, None when there is none (fixed by F10)",
    "protect/protections.py": "the word 'spot' names a vault with no leverage",
    "protect/trades.py": "the word 'spot' names a vault with no leverage",
}
SPOT_READ = re.compile(r"spot_tick|spot_sqrt|slot0|sqrt_price|sqrtPriceX96|\bspot\b")


def _modules_reading_spot() -> set[str]:
    return {p.relative_to(SRC).as_posix() for p in SRC.rglob("*.py") if SPOT_READ.search(p.read_text(encoding="utf-8"))}


def test_every_module_that_reads_a_spot_price_has_a_recorded_verdict() -> None:
    found = _modules_reading_spot()
    assert not found - PRICE_PATHS.keys(), (
        f"a new module reads the pool's spot price: {sorted(found - PRICE_PATHS.keys())}. Decide whether it can ever "
        "stand in for a missing TWAP or reference, add a test here that it refuses instead, then register it."
    )
    assert not PRICE_PATHS.keys() - found, f"no longer reads spot, drop the entry: {sorted(PRICE_PATHS.keys() - found)}"


SPOT_FOR_TWAP = re.compile(
    r"twap\w*\s+or\s+[\w.]*spot"  # twap or spot
    r"|[\w.]*spot\w*\s+if\s+[\w.]*twap\w*\s+is\s+None"  # spot if twap is None
    r"|[\w.]*twap\w*\s+is\s+not\s+None\s+else\s+[\w.]*spot"  # twap if twap is not None else spot
    r"|[\w.]*twap\w*\s+is\s+None\s+else\s+[\w.]*spot"
    r"|[\w.]*twap\w*\s*,\s*[\w.]*spot\w*\s*\)\s*\[0\]"
    r"|\.get\(\s*[\"']?twap[^)]*spot",
    re.IGNORECASE,
)
REF_FOR_TWAP = re.compile(r"ref_tick\s+or\s+[\w.]*(?:spot|twap)|[\w.]*(?:spot|twap)\w*\s+or\s+[\w.]*ref_tick")


def test_the_expressions_that_would_swap_spot_in_for_the_twap_are_caught() -> None:
    """The guard has to match the line that was in ``spine/facts.py`` before F10, and each spelling of it."""
    for bad in (
        "value_at_tick(a0, pf.twap_tick or pf.spot_tick, gas_wei)",
        "tick = spot_tick if twap_tick is None else twap_tick",
        "tick = twap_tick if twap_tick is not None else spot_tick",
        "tick = pool.twap_tick if pool.twap_tick is None else pool.spot_tick",
    ):
        assert SPOT_FOR_TWAP.search(bad), bad
    assert not SPOT_FOR_TWAP.search("dev = pool.spot_tick - pool.twap_tick")


def test_no_core_source_takes_spot_where_the_twap_or_the_reference_is_missing() -> None:
    hits = [
        f"{p.relative_to(SRC).as_posix()}:{n}: {line.strip()}"
        for p in SRC.rglob("*.py")
        for n, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1)
        if SPOT_FOR_TWAP.search(line) or REF_FOR_TWAP.search(line)
    ]
    assert not hits, "spot stands in for a missing price:\n" + "\n".join(hits)


# ------------------------------------------------------------------------------------------------ the kernel

SELL_QTY = 50 * 10**18


def _ruling(buy: bool, **changes: Any) -> Ruling:
    if buy:
        p = proposal()
        return rule(p, facts(p, **changes))
    p = proposal(buy=False, amount_in=SELL_QTY)
    changes.setdefault("vault", vault(**holding()))
    return rule(p, facts(p, **changes))


def _gate(r: Ruling, n: int) -> Any:
    return next(v for v in r.verdicts if v.gate == n)


def test_the_baseline_buy_is_allowed_so_the_refusals_below_come_from_the_missing_source() -> None:
    r = _ruling(True)
    assert r.approved_amount_in == r.proposal.amount_in, r.binding_reason


@pytest.mark.parametrize("buy", [True, False], ids=["buy", "sell"])
def test_a_stale_world_reference_stops_a_buy_and_a_sell_and_says_so(buy: bool) -> None:
    r = _ruling(buy, pool=pool(ref_fresh=False))
    assert r.approved_amount_in == 0 and r.binding_gate == 3
    assert "stale" in _gate(r, 3).reason and _gate(r, 3).status is GateStatus.FIRED


@pytest.mark.parametrize("buy", [True, False], ids=["buy", "sell"])
def test_a_pool_with_no_twap_stops_a_buy_and_a_sell_and_is_not_priced_at_spot(buy: bool) -> None:
    r = _ruling(buy, pool=pool(twap_tick=None))
    assert r.approved_amount_in == 0 and r.binding_gate == 3
    assert "TwapUnavailable" in _gate(r, 3).reason


def test_with_no_twap_every_gate_that_needs_it_reports_not_evaluated_never_passed() -> None:
    """A buy with no TWAP: the gates that price against it are NOT EVALUATED (a refusal), not quietly passed."""
    r = _ruling(True, pool=pool(twap_tick=None))
    for n in (6, 7, 11):
        v = _gate(r, n)
        assert v.status is GateStatus.NOT_EVALUATED and v.ceiling == 0, (n, v)
        assert v.reason.startswith("NOT EVALUATED"), v.reason


def test_a_ruling_never_passes_a_gate_whose_input_is_missing() -> None:
    """Every input a gate needs, taken away one at a time: no gate that needed it may read PASSED for a buy."""
    cases: dict[str, tuple[dict[str, Any], tuple[int, ...]]] = {
        "no quote": ({"quote": None}, (3, 7, 12)),
        "no simulation": ({"simulation": None}, (5,)),
        "no twap": ({"pool": pool(twap_tick=None)}, (3, 6, 7, 11)),
        "twap over another window": ({"pool": pool(twap_window=900)}, (3,)),
        "old snapshot": ({"snapshot_age_s": 3_600}, (3,)),
        "old quote": ({"quote": quote_for(proposal(), age_s=3_600)}, (3,)),
        "gas not valued": ({"quote": quote_for(proposal(), gas_cost_quote=None)}, (12,)),
    }
    for name, (changes, gates) in cases.items():
        r = rule(proposal(), facts(**changes))
        assert r.approved_amount_in == 0, name
        for n in gates:
            assert _gate(r, n).status is not GateStatus.PASSED, (name, n, _gate(r, n))


def test_a_world_price_too_old_for_the_policy_refuses_a_buy_but_not_a_sell() -> None:
    old = Policy().max_reference_age_s + 1
    assert _ruling(True, pool=pool(ref_age_s=old)).approved_amount_in == 0
    assert _ruling(False, pool=pool(ref_age_s=old)).approved_amount_in == SELL_QTY


def test_gas_that_cannot_be_valued_refuses_the_buy_and_names_why_and_a_sell_still_goes() -> None:
    p = proposal()
    r = rule(p, facts(p, quote=quote_for(p, gas_cost_quote=None)))
    g12 = _gate(r, 12)
    assert r.approved_amount_in == 0 and g12.status is GateStatus.NOT_EVALUATED
    assert "gas could not be valued" in g12.reason and "no TWAP" in g12.reason
    s = proposal(buy=False, amount_in=SELL_QTY)
    assert rule(s, facts(s, vault=vault(**holding()), quote=quote_for(s, gas_cost_quote=None))).approved


def test_the_facts_with_unvalued_gas_hash_and_replay() -> None:
    p = proposal()
    f = facts(p, quote=quote_for(p, gas_cost_quote=None))
    assert facts_hash(f) == facts_hash(dataclasses.replace(f))
    assert rule(p, f).ruling_id == rule(p, f).ruling_id


def test_a_pool_pushed_off_its_twap_or_the_world_is_refused_and_spot_never_becomes_the_price() -> None:
    far = pool(spot_tick=TICK + 400)
    r = _ruling(True, pool=far)
    assert r.approved_amount_in == 0 and "SpotOffTwap" in _gate(r, 7).reason
    off_world = pool(ref_tick=TICK - 400)
    r = _ruling(True, pool=off_world)
    assert r.approved_amount_in == 0 and _gate(r, 7).status is GateStatus.FIRED, "the world price binds, not spot"


def test_the_whole_gate_list_is_still_the_thirteen_these_tests_were_written_against() -> None:
    assert [g.__name__ for g in GATES][:3] == ["g1_halt", "g2_mandate", "g3_freshness"] and len(GATES) == 13


# ------------------------------------------------------------------------------------------------ gas in facts


class FakeRpc:
    """Answers the three plain calls ``spine.facts.build`` makes itself; everything else is patched out."""

    def request(self, method: str, params: list[Any]) -> Any:
        if method == "eth_getBlockByNumber":
            return {"hash": "0x" + "ab" * 32, "number": hex(30_000_000), "timestamp": hex(NOW)}
        if method == "eth_gasPrice":
            return hex(10**9)
        raise AssertionError(f"unexpected {method}")


GAS_POOL = "0x" + "11" * 20
OTHER_ASSET = "0x" + "22" * 20
GAS_WEI = (lambda gas_estimate: decision_gas_units(gas_estimate) * 10**9)(80_000)


def _patch_chain(
    mp: pytest.MonkeyPatch, trading: dict[str, Any], gas_pool: dict[str, Any] | None = None, listed: str = GAS_POOL
) -> None:
    """The vault, the pools and the quoter as the chain would answer them, for ``build``."""
    by_pool = {POOL.lower(): trading}
    if gas_pool is not None:
        by_pool[GAS_POOL.lower()] = gas_pool

    def read_vault(_rpc: Any, _vault: str, pool_addr: str, _chain: int, _at: str) -> Any:
        spec = by_pool[pool_addr.lower()]
        return vault(), spec["config"], "0x" + "bb" * 20, "0x" + "cc" * 20

    def read_pool(_rpc: Any, _vault: str, config: Any, *_a: Any, **_k: Any) -> Any:
        return next(s["pool"] for s in by_pool.values() if s["config"] is config)

    mp.setattr(spine_facts, "read_vault", read_vault)
    mp.setattr(spine_facts, "read_pool", read_pool)
    mp.setattr(spine_facts, "call_view", lambda *_a, **_k: (listed,))
    mp.setattr(
        spine_facts,
        "quote_exact_input",
        lambda *_a, **_k: Quote(True, None, 10**18, 20, trading["pool"].spot_sqrt, 80_000),
    )
    mp.setattr(spine_facts, "current_locks", lambda *_a, **_k: [])
    mp.setattr(spine_facts, "consecutive_rejections", lambda _l: 0)
    mp.setattr(spine_facts, "predictions", lambda _l: ())


def _build() -> Facts:
    return build(
        FakeRpc(),  # type: ignore[arg-type]
        vault="0x" + "dd" * 20,
        pool=POOL,
        chain_id=177,
        proposal=proposal(),
        stage=SimulationStage.QUOTE,
        certified=True,
        engine_halted=None,
        ledger=None,  # type: ignore[arg-type]
        proposer=Proposer(3_000, 1_000, Decimal("1.5")),
        agent="0x" + "ee" * 20,
    )


def _spec(**pool_changes: Any) -> dict[str, Any]:
    p = pool(**pool_changes)
    return {"pool": p, "config": p.config}


def test_gas_is_valued_at_the_twap_never_at_spot(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain(monkeypatch, _spec(spot_tick=TICK + 3_000))
    got = _build().quote
    assert got is not None and got.gas_cost_quote == value_at_tick(True, TICK, GAS_WEI)
    assert got.gas_cost_quote != value_at_tick(True, TICK + 3_000, GAS_WEI), "spot is 35% off the TWAP here"


def test_gas_with_no_twap_is_not_valued_rather_than_valued_at_spot(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain(monkeypatch, _spec(twap_tick=None))
    got = _build().quote
    assert got is not None and got.gas_cost_quote is None


def test_a_twap_of_tick_zero_is_a_price_and_is_used_not_dropped_for_spot(monkeypatch: pytest.MonkeyPatch) -> None:
    """``twap or spot`` treated tick 0 (a price of exactly 1) as missing."""
    _patch_chain(monkeypatch, _spec(twap_tick=0, spot_tick=40))
    got = _build().quote
    assert got is not None and got.gas_cost_quote == value_at_tick(True, 0, GAS_WEI)


def test_gas_priced_at_another_pool_uses_that_pools_twap_and_not_its_spot(monkeypatch: pytest.MonkeyPatch) -> None:
    trading = _spec()
    trading["config"] = dataclasses.replace(trading["config"], asset=OTHER_ASSET)
    trading["pool"] = dataclasses.replace(trading["pool"], config=trading["config"])
    gas = _spec(twap_tick=-100, spot_tick=-60)
    gas["config"] = dataclasses.replace(gas["config"], pool=GAS_POOL)
    gas["pool"] = dataclasses.replace(gas["pool"], config=gas["config"])
    _patch_chain(monkeypatch, trading, gas)
    got = _build().quote
    assert got is not None and got.gas_cost_quote == value_at_tick(True, -100, GAS_WEI)
    gas_without = dict(gas, pool=dataclasses.replace(gas["pool"], twap_tick=None))
    _patch_chain(monkeypatch, trading, gas_without)
    got = _build().quote
    assert got is not None and got.gas_cost_quote is None


def test_no_whsk_pool_listed_refuses_the_decision_instead_of_pricing_gas_at_another_asset() -> None:
    with pytest.raises(ValueError, match="lists no WHSK pool"):
        hsk_pool(POOL, OTHER_ASSET, 177, lambda _a: "0x" + "00" * 20)
    with pytest.raises(ValueError, match="no wrapped HSK known for chain 1"):
        hsk_pool(POOL, WHSK, 1, lambda _a: GAS_POOL)
    assert hsk_pool(POOL, WHSK, 177, lambda _a: GAS_POOL) == POOL


class ViewRpc:
    """An ``eth_call`` node whose answers are scripted by function name."""

    def __init__(self, answers: dict[str, Callable[[], bytes]]) -> None:
        self.answers = answers

    def call(self, _to: str, data: bytes, _block: Any) -> bytes:
        for name, answer in self.answers.items():
            if data[:4] == _selector(name):
                return answer()
        raise AssertionError(f"unscripted call {data[:4].hex()}")


def _selector(name: str) -> bytes:
    from daruma_core.chain.reader import selector

    return selector(name, ("address",) if name == "poolOfAsset" else ())


def test_arbitrage_gas_with_no_whsk_pool_listed_is_refused_not_priced_at_zero_address() -> None:
    rpc = ViewRpc({"poolOfAsset": lambda: encode(["address"], ["0x" + "00" * 20])})
    with pytest.raises(ValueError, match="lists no WHSK pool"):
        gas_in_quote(rpc, 177, "0x" + "dd" * 20, "0x" + "ff" * 20, 10**15, 1)  # type: ignore[arg-type]


# ------------------------------------------------------------------------------------------------ the chain's TWAP


def test_a_pool_whose_history_is_too_short_has_no_twap_not_its_spot() -> None:
    def old() -> bytes:
        raise Reverted("0x" + "4f4c44")  # "OLD"

    def down() -> bytes:
        raise ChainError("the node did not answer")

    for fail in (old, down):
        rpc = ViewRpc({"observe": fail})
        rpc.answers = {"observe": fail}
        assert _observe(rpc) is None


def _observe(rpc: ViewRpc) -> int | None:
    from daruma_core.chain import reader

    class Shim:
        def call(self, to: str, data: bytes, block: Any) -> bytes:
            if data[:4] == reader.selector("observe", ("uint32[]",)):
                return rpc.answers["observe"]()
            raise AssertionError("unscripted")

    return mean_tick(Shim(), POOL, 1_800, "latest")  # type: ignore[arg-type]


def test_a_twap_is_the_mean_of_the_cumulatives_and_is_zero_when_flat() -> None:
    from daruma_core.chain import reader

    class Shim:
        def call(self, to: str, data: bytes, block: Any) -> bytes:
            return encode(["int56[]", "uint160[]"], [[1_000, 1_000 + 1_800 * -301_656], [0, 0]])

    assert reader.mean_tick(Shim(), POOL, 1_800, "latest") == -301_656  # type: ignore[arg-type]


# ------------------------------------------------------------------------------------------------ the world reference


def test_a_reference_from_too_few_or_split_venues_is_down_with_no_price() -> None:
    one = fuse([FOUR[0]], REF_NOW, Decimal(20), "BUY")
    assert one.state is State.DOWN and one.mid is None and one.size_price is None
    split = fuse([vb("gate", "0.0800"), vb("kucoin", "0.0800"), vb("hashkey", "0.0900"), vb("mexc", "0.0900")],
                 REF_NOW, Decimal(20), "BUY")  # fmt: skip
    assert split.state is State.DOWN and split.mid is None and "two camps" in split.why
    stale = fuse(FOUR, REF_NOW + 60_000, Decimal(20), "BUY")
    assert stale.state is State.DOWN and stale.mid is None
    assert fuse([], REF_NOW, Decimal(20), "BUY").mid is None


def test_apro_is_a_check_beside_the_venues_and_never_the_price_when_they_are_down() -> None:
    apro = snapshot.Apro(Decimal("0.0804"), REF_NOW // 1000 - 60, None, "fresh")
    snap, ref, _h = snapshot.take([FOUR[0]], {"mexc": "timeout"}, apro, REF_NOW, Decimal(20), "BUY")
    assert ref.mid is None and snap["result"]["tick"] is None and snap["result"]["state"] == "down"
    assert snapshot.judge_apro(Decimal("0.0804"), REF_NOW // 1000, REF_NOW // 1000, None).agrees is None


def test_the_testnet_average_stands_in_for_the_world_on_chain_133_only_and_says_what_it_is() -> None:
    class Node:
        def __init__(self, chain: int, avg: int | None) -> None:
            self.chain, self.avg = chain, avg

        def request(self, method: str, params: list[Any]) -> Any:
            assert method == "eth_chainId"
            return hex(self.chain)

        def call(self, to: str, data: bytes, block: Any) -> bytes:
            if self.avg is None:
                raise Reverted("0x4f4c44")
            window = 3_600
            return encode(["int56[]", "uint160[]"], [[0, self.avg * window], [0, 0]])

    with pytest.raises(ValueError, match="testnet only"):
        testnet.testnet_reference(Node(177, 5), POOL, "latest")  # type: ignore[arg-type]
    short = testnet.testnet_reference(Node(133, None), POOL, "latest")  # type: ignore[arg-type]
    assert short.tick is None and "too short" in short.why
    ok = testnet.testnet_reference(Node(133, -300_000), POOL, "latest")  # type: ignore[arg-type]
    assert ok.tick == -300_000 and "not a world price" in ok.label


class NoRecord:
    def __init__(self) -> None:
        self.snapshots: list[dict[str, Any]] = []

    def reference(self, snap: dict[str, Any], _h: str) -> None:
        self.snapshots.append(snap)


def _keeper_pool(spot: int = TICK) -> KeeperPool:
    feed = FeedState(True, 50, 200, 60, 3_600, TICK, NOW - 100, 200)
    return KeeperPool(POOL, WHSK, feed, spot, TICK, True)


def test_on_mainnet_with_every_venue_failing_the_target_is_down_even_with_spot_and_apro_in_hand(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runner, "world_pool", lambda *_a, **_k: WorldPool("HSK", snapshot.WHSK_USDT, "ok"))
    monkeypatch.setattr(venues, "read_all", lambda **_k: ([], {"gate": "timeout", "kucoin": "timeout"}))
    monkeypatch.setattr(
        snapshot, "read_apro", lambda *_a, **_k: snapshot.Apro(Decimal("0.0804"), NOW - 60, None, "fresh")
    )
    rec = NoRecord()
    target = runner.WorldTargets()(object(), rec, "latest", NOW * 1000, 177, _keeper_pool(spot=TICK + 3), "0x")  # type: ignore[arg-type]
    assert target.tick is None and target.state == "down"
    assert len(rec.snapshots) == 1, "the failed reading is recorded, with why"


def test_on_mainnet_a_pool_with_no_world_asset_has_no_target(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runner, "world_pool", lambda *_a, **_k: WorldPool(None, None, "not a pool the venues quote"))
    target = runner.WorldTargets()(object(), NoRecord(), "latest", NOW * 1000, 177, _keeper_pool(), "0x")  # type: ignore[arg-type]
    assert target.tick is None and target.state == "down" and "not a pool" in target.why


def test_the_chain_the_keeper_runs_on_decides_the_reference_and_testnets_is_labelled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    labelled = testnet.TestnetReference(-300_000, 3_600, testnet.LABEL, "mean tick over 3600 s")
    monkeypatch.setattr(testnet, "testnet_reference", lambda *_a, **_k: labelled)
    t = runner.WorldTargets()(object(), NoRecord(), "latest", NOW * 1000, 133, _keeper_pool(), "0x")  # type: ignore[arg-type]
    assert t.state == "testnet" and "not a world price" in t.why
    short = testnet.TestnetReference(None, 0, testnet.LABEL, "the pool's history is too short for any average")
    monkeypatch.setattr(testnet, "testnet_reference", lambda *_a, **_k: short)
    t = runner.WorldTargets()(object(), NoRecord(), "latest", NOW * 1000, 133, _keeper_pool(), "0x")  # type: ignore[arg-type]
    assert t.tick is None and t.state == "down"


def test_a_down_reference_writes_nothing_and_says_buying_stops() -> None:
    feed = FeedState(True, 50, 200, 60, 3_600, TICK, NOW - 100, 200)
    actions, alerts = reference_duty(POOL, feed, Target(None, "down", "0 agreeing venue(s)"), NOW)
    assert actions == [] and any("buying stops" in a.reason for a in alerts)
    degraded = reference_duty(POOL, feed, Target(TICK + 40, "degraded", "2 agreeing venues"), NOW + 600)
    assert any("degraded" in a.reason for a in degraded[1]), "a thinner reference is written with its state said"
