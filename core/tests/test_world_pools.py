"""Every listed pool gets its own world price (B9a): the venues read HSK, ETH and BTC against USDT; a snapshot records
its asset and reproduces; the asset and the pool's token order are read from the chain; and the keeper writes the
reference of every listed pool, WETH/USDT beside WHSK/USDT, in one pass."""

from __future__ import annotations

from collections.abc import Iterator
from decimal import Decimal
from pathlib import Path

import pytest

from daruma_core.chain.reader import Rpc, call_view, read_keeper_facts
from daruma_core.chain.vault import Trade
from daruma_core.keeper.duties import Target
from daruma_core.keeper.runner import Keeper
from daruma_core.kernel.approval import Approval
from daruma_core.kernel.approval import Signer as ApprovalSigner
from daruma_core.ledger.chain import Ledger, Signer
from daruma_core.reference import snapshot, venues
from daruma_core.reference.assets import MAINNET_USDT, world_pool
from daruma_core.reference.fuse import fuse
from fork import ACCOUNTS, POOL, Fork, calldata, start
from test_reader import USD, _decide

NOW = 1_795_869_605_000
WETH = "0xefd4bC9afD210517803f293ABABd701CaeeCdfd0"
WBTC = "0x6119ca49a79f5825c8b345f8d7ac36b272565b14"
WHSK = "0xB210D2120d57b758EE163cFfb43e73728c471Cf1"
WETH_POOL = "0xb92b79ed6b370d5cfee2e14b1d0983c258304c16"
WBTC_POOL = "0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a"
GATE_ETH = {"current": NOW - 300, "update": NOW - 600,
            "asks": [["1648.85", "0.5"], ["1648.88", "2.0543"], ["1649", "3.8"]],
            "bids": [["1648.84", "20.5052"], ["1648.81", "1.0695"], ["1648.8", "4"]]}  # fmt: skip
HASHKEY_BTC = {"t": NOW - 400, "b": [["59228.51", "0.5"], ["59200.67", "0.3"]],
               "a": [["59232.06", "0.4"], ["59259.9", "0.25"]]}  # fmt: skip


def test_a_venue_book_names_its_asset_and_an_unknown_asset_is_refused() -> None:
    eth = venues.parse_gate(GATE_ETH, NOW - 500, NOW, "ETH")
    btc = venues.parse_hashkey(HASHKEY_BTC, NOW - 500, NOW, "BTC")
    assert eth.book.symbol == "gate:ETH/USDT" and btc.book.symbol == "hashkey:BTC/USDT"
    assert eth.book.bids[0].price == Decimal("1648.84")
    assert venues.urls("ETH")["kucoin"].endswith("symbol=ETH-USDT")
    assert venues.urls("BTC")["mexc"].startswith("https://api.mexc.com/api/v3/depth?symbol=BTCUSDT")
    with pytest.raises(venues.VenueError, match="no world price is read for 'DOGE'"):
        venues.urls("DOGE")


def test_a_snapshot_records_its_asset_and_one_written_before_assets_still_checks_as_hsk() -> None:
    books = [venues.parse_gate(GATE_ETH, NOW - 500, NOW, "ETH")]
    form = snapshot.PoolForm(asset_is_token0=False, asset_decimals=18, quote_decimals=6)
    snap, _, _ = snapshot.take(books, {}, None, NOW, Decimal(20), "BUY", form, asset="ETH")
    assert snap["asset"] == "ETH" and snapshot.check(snap)
    old, _, _ = snapshot.take([venues.parse_gate(GATE_ETH, NOW - 500, NOW)], {}, None, NOW, Decimal(20), "BUY")
    del old["asset"]
    assert snapshot.check(old), "a record from before this change reproduces as HSK"


@pytest.mark.live
def test_live_eth_and_btc_fuse_within_one_percent_of_every_venue() -> None:
    for asset in ("ETH", "BTC"):
        books, failed = venues.read_all(asset=asset)
        assert len(books) >= 3, failed
        ref = fuse(books, venues._now_ms(), Decimal(20), "BUY")
        assert ref.mid is not None, ref.why
        for b in books:
            mid = (b.book.bids[0].price + b.book.asks[0].price) / 2
            assert abs(mid - ref.mid) / ref.mid < Decimal("0.01"), (asset, b.venue, mid, ref.mid)


@pytest.mark.live
def test_the_asset_and_token_order_of_each_mainnet_pool_are_read_from_the_chain() -> None:
    rpc = Rpc("https://mainnet.hsk.xyz")
    hsk = world_pool(rpc, POOL, WHSK, MAINNET_USDT, "latest")
    eth = world_pool(rpc, WETH_POOL, WETH, MAINNET_USDT, "latest")
    btc = world_pool(rpc, WBTC_POOL, WBTC, MAINNET_USDT, "latest")
    assert (hsk.asset, eth.asset, btc.asset) == ("HSK", "ETH", "BTC"), (hsk.why, eth.why, btc.why)
    assert hsk.form == snapshot.WHSK_USDT
    assert eth.form is not None and btc.form is not None
    assert btc.form.asset_decimals == 8 and eth.form.asset_decimals == 18 and eth.form.quote_decimals == 6
    (t0,) = call_view(rpc, WETH_POOL, "token0", (), ("address",), (), "latest")
    assert eth.form.asset_is_token0 == (str(t0).lower() == WETH.lower())
    wrong = world_pool(rpc, WETH_POOL, WHSK, MAINNET_USDT, "latest")
    assert wrong.asset is None and "not the vault's asset" in wrong.why


@pytest.fixture(scope="module")
def fork() -> Iterator[Fork]:
    f = start(18_614)
    try:
        yield f
    finally:
        f.stop()


@pytest.mark.fork
def test_the_keeper_writes_the_reference_of_every_listed_pool_in_one_pass(fork: Fork, tmp_path: Path) -> None:
    head, _ = fork.head()
    (slot0,) = [call_view(fork.rpc, WETH_POOL, "slot0", (), ("uint160", "int24", "uint16", "uint16", "uint16",
                                                               "uint8", "bool"), (), head)]  # fmt: skip
    spot = int(slot0[1])
    cfg = "(bool,uint24,uint24,uint32,uint32)"
    fork.send("owner", fork.feed, calldata("configure", ("address", cfg, "int24"),
                                           (WETH_POOL, (True, 500, 2000, 0, 86_400), spot)))  # fmt: skip
    fork.send("owner", fork.vault, calldata("queuePool", ("address", "uint128"), (WETH_POOL, 0)))
    fork.warp(3_601)
    fork.send("stranger", fork.vault, calldata("applyPool", (), ()))
    fork.refresh_reference()
    head, now = fork.head()
    facts = read_keeper_facts(fork.rpc, fork.vault, head)
    assert {p.pool.lower() for p in facts.pools} == {POOL.lower(), WETH_POOL.lower()}
    assert facts.pool(WETH_POOL).asset.lower() == WETH.lower()

    sent: list[Approval] = []

    class Gateway:
        def submit(self, approval: Approval) -> dict[str, object]:
            sent.append(approval)
            t = approval.terms
            # the calls the keeper's engine would make, in the order the pass gives them
            if t["kind"] == "refUpdate":
                fork.send("keeper", fork.feed, calldata("update", ("address", "int24"), (t["pool"], t["tick"])))
            elif t["kind"] == "settle":
                fork.send("keeper", fork.book, calldata("settle", ("uint256",), (t["id"],)))
            elif t["kind"] == "checkpoint":
                fork.send("keeper", fork.vault, calldata("checkpoint", (), ()))
            return {"intentId": "0x" + f"{len(sent):064x}", "state": "FINAL"}

        def state(self, intent_id: str) -> str:
            return "FINAL"

    worlds = {POOL.lower(): facts.pool(POOL).feed.tick + 30, WETH_POOL.lower(): spot - 25}
    lg = Ledger(tmp_path / "keeper", Signer(bytes(range(96, 128))))
    lg.genesis(chain_id=177, vault=fork.vault, book=fork.book, policy_hash="00" * 32)
    k = Keeper(
        rpc=fork.rpc, gateway=Gateway(), ledger=lg, signer=ApprovalSigner(177, fork.vault, ACCOUNTS["keeper"]),
        approval_key=bytes(range(64, 96)), vault=fork.vault,
        target_for=lambda rpc, rec, block, now_ms, chain_id, pool, quote: Target(worlds[pool.pool.lower()], "ok", "t"),
    )  # fmt: skip
    actions, _ = k.pass_once()
    refs = [a.terms for a in actions if a.terms["kind"] == "refUpdate"]
    assert {str(r["pool"]).lower() for r in refs} == set(worlds)
    head, _ = fork.head()
    after = read_keeper_facts(fork.rpc, fork.vault, head)
    for pool, tick in worlds.items():
        assert after.pool(pool).feed.tick == tick, "each pool's reference landed on chain"

    # a decision about WHSK/USDT comes due in a calm market: only that pool's feed is written for it
    _, now = fork.head()
    decision_id = _decide(fork, Trade(POOL, True, 1 * USD, 1, now + 100, 0), b"two-pools")
    fork.warp(3_601)
    sent.clear()
    actions, _ = k.pass_once()
    refs = [a.terms for a in actions if a.terms["kind"] == "refUpdate"]
    assert [str(r["pool"]).lower() for r in refs] == [POOL.lower()], refs
    assert {"kind": "settle", "id": decision_id} in [a.terms for a in actions]

    # and a decision about WETH/USDT forces only that pool's write
    _, now = fork.head()
    weth_id = _decide(fork, Trade(WETH_POOL, True, 1 * USD, 1, now + 100, 0), b"weth-due", WETH_POOL)
    fork.warp(3_601)
    actions, _ = k.pass_once()
    refs = [a.terms for a in actions if a.terms["kind"] == "refUpdate"]
    assert [str(r["pool"]).lower() for r in refs] == [WETH_POOL.lower()], refs
    assert {"kind": "settle", "id": weth_id} in [a.terms for a in actions]

    # an alert still in force with new numbers is recorded once, not every pass
    worlds[WETH_POOL.lower()] = None  # type: ignore[assignment]
    k.target_for = lambda rpc, rec, block, now_ms, chain_id, pool, quote: (
        Target(None, "down", f"split by {now_ms % 97} bps") if pool.pool.lower() == WETH_POOL.lower()
        else Target(pool.feed.tick, "ok", "t")
    )  # fmt: skip
    before = lg.count()
    k.pass_once()
    fork.warp(30)
    k.pass_once()
    downs = [lg.body_of(i) for i in range(before, lg.count()) if "split by" in str(lg.body_of(i).get("reason", ""))]
    assert len(downs) == 1, downs
    lg.close()


def test_two_pools_alerts_are_never_one_alert_and_the_same_alert_with_new_numbers_is() -> None:
    from daruma_core.keeper.duties import FeedState, reference_duty

    feed = FeedState(True, 500, 2000, 0, 86_400, 0, NOW // 1000 - 60, 2000)
    _, a = reference_duty(POOL, feed, Target(900, "ok", "t"), NOW // 1000)
    _, b = reference_duty(WETH_POOL, feed, Target(-700, "ok", "t"), NOW // 1000)
    _, c = reference_duty(POOL, feed, Target(1_200, "ok", "t"), NOW // 1000)
    seen: list[dict[str, object]] = []

    class Book:
        def append(self, kind: str, body: dict[str, object]) -> None:
            seen.append(body)

    k = Keeper.__new__(Keeper)
    k.alerts_seen = {}
    k.ledger = Book()  # type: ignore[assignment]
    for al in a + b + c:
        k._alert(al, "0x00")
    pools = [str(x["reason"]).split(":")[0] for x in seen]
    assert pools == [POOL, WETH_POOL], "one alert per pool; the same pool's with new numbers is still in force"


@pytest.mark.live
def test_the_mainnet_target_for_weth_and_wbtc_is_fused_recorded_and_checked_by_apro(tmp_path: Path) -> None:
    from daruma_core.chain.reader import KeeperPool
    from daruma_core.keeper.duties import FeedState
    from daruma_core.keeper.runner import world_target
    from daruma_core.ledger.recorder import Recorder
    from daruma_core.reference.ticks import price_for_tick

    rpc = Rpc("https://mainnet.hsk.xyz")
    lg = Ledger(tmp_path / "live", Signer(bytes(range(96, 128))))
    lg.genesis(chain_id=177, vault=WHSK, book=WHSK, policy_hash="00" * 32)
    blank = FeedState(True, 500, 2000, 0, 86_400, 0, 0, 2000)
    for pool, asset in ((WETH_POOL, WETH), (WBTC_POOL, WBTC)):
        kp = KeeperPool(pool, asset, blank, 0, 0, True)
        now_ms = venues._now_ms()
        t = world_target(rpc, Recorder(lg), "latest", now_ms, 177, kp, MAINNET_USDT)
        assert t.tick is not None and t.state in {"ok", "degraded"}, t.why
        wp = world_pool(rpc, pool, asset, MAINNET_USDT, "latest")
        assert wp.form is not None
        usd = price_for_tick(t.tick, asset_is_token0=wp.form.asset_is_token0, asset_decimals=wp.form.asset_decimals,
                             quote_decimals=wp.form.quote_decimals)  # fmt: skip
        books, _ = venues.read_all(asset=str(wp.asset))
        mid = (books[0].book.bids[0].price + books[0].book.asks[0].price) / 2
        assert abs(usd - mid) / mid < Decimal("0.01"), (asset, usd, mid)
    snaps = [lg.body_of(i) for i in range(1, lg.count())]
    assert [s["reference"]["asset"] for s in snaps if "reference" in s] == ["ETH", "BTC"]
    assert all(snapshot.check(s["reference"]) for s in snaps if "reference" in s)
    assert all(s["reference"]["apro"]["price"] is not None for s in snaps if "reference" in s), (
        "APRO read for ETH and BTC"
    )
    lg.close()
