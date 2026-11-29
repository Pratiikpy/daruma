"""The hypothesis registry (E3, PRD T2') on synthetic frames shaped like the recorder's: a planted edge survives every
kill condition, pure noise is killed, too few trades is no verdict, and a hypothesis cannot be tested before it is
registered. Verdicts are recorded with their data window, and the record verifies."""

from __future__ import annotations

import random
from dataclasses import replace
from decimal import Decimal
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest

from daruma_core.hypotheses.backtest import MIN_TRADES, judge, series, trades
from daruma_core.hypotheses.registry import DECIMALS, HYPOTHESES, dataset_hash, evaluate, register
from daruma_core.ledger.chain import Ledger, Signer, verify_directory
from daruma_core.validation.trial_ledger import TrialLedger

MIN_MS = 60_000
START = 1_795_000_000_000
H = HYPOTHESES[0]


def frame(at_ms: int, pool: Decimal, world: Decimal, fee: float = 0.003) -> dict[str, Any]:
    """A frame of the WHSK pool: 20 USDT buys at the pool's price plus its fee; the bought amount sells back at the
    pool's price less its fee. ``world`` is the reference price the frame recorded beside it."""
    spend = 20 * 10**6
    got = int(Decimal(20) / (pool * Decimal(1 + fee)) * Decimal(10) ** 18)
    back = int(Decimal(got) / Decimal(10) ** 18 * pool * Decimal(1 - fee) * 10**6)
    quotes = {
        "world": "HSK",
        "buy": {"ok": True, "in": spend, "out": got},
        "sell": {"ok": True, "in": got, "out": back},
    }
    ref = {"snapshot": {"result": {"mid": str(world)}}}
    return {"atMs": at_ms, "gasPriceWei": 10**9, "pools": [quotes], "references": {"HSK": ref}}


def noise(days: int, seed: int) -> list[dict[str, Any]]:
    """The null: the pool's price walks at random and the world price is the pool's plus independent noise, so a gap
    below the world says nothing about where the pool goes next."""
    rng = random.Random(seed)
    pool = Decimal("0.08")
    out = []
    for n in range(days * 1440):
        pool *= Decimal(1 + rng.gauss(0, 0.0005))
        out.append(frame(START + n * MIN_MS, pool, pool * Decimal(1 + rng.gauss(0, 0.008))))
    return out


def planted(days: int, seed: int) -> list[dict[str, Any]]:
    """Every hour the pool dips 2% below the world, and five minutes later it sits 1.5% above it."""
    rng = random.Random(seed)
    world = Decimal("0.08")
    out = []
    for n in range(days * 1440):
        world *= Decimal(1 + rng.gauss(0, 0.00002))
        shift = {0: -0.02, 5: 0.015}.get(n % 60, rng.gauss(0, 0.0005))
        out.append(frame(START + n * MIN_MS, world * Decimal(1 + shift), world))
    return out


def test_a_trade_is_net_of_the_pool_fee_and_gas_and_never_overlaps() -> None:
    pts = series(planted(1, 1), "HSK", DECIMALS)
    ts = trades(pts, 100, 300)
    assert len(ts) == 24, "one dip an hour, held five minutes: 24 trades in a day, none overlapping"
    assert all(t.exit_ms - t.entry_ms >= 300_000 for t in ts)
    assert all(b.entry_ms > a.exit_ms for a, b in pairwise(ts))
    # bought 2% below the world and sold 1.5% above it, paying the 0.30% fee each way: about 2.9%, less gas
    assert all(0.025 < t.ret < 0.035 for t in ts)


def test_a_planted_edge_survives_every_kill_condition() -> None:
    v = judge(H.name, series(planted(5, 2), "HSK", DECIMALS), list(H.grid))
    assert v.outcome == "survived", v.reasons
    assert v.best["thresholdBps"] in (25, 50, 100, 150) and v.best["holdS"] == 300
    assert v.dsr is not None and v.dsr["dsr"] >= 0.95 and v.pbo is not None and v.pbo["pbo"] <= 0.5


def test_pure_noise_is_killed_and_says_why() -> None:
    v = judge(H.name, series(noise(5, 3), "HSK", DECIMALS), list(H.grid))
    assert v.outcome == "killed"
    assert any("not above zero" in r or "deflated Sharpe" in r for r in v.reasons), v.reasons


def test_too_few_trades_is_no_verdict_either_way() -> None:
    v = judge(H.name, series(planted(1, 4)[:120], "HSK", DECIMALS), list(H.grid))
    assert v.outcome == "insufficient data" and str(MIN_TRADES) in v.reasons[0]


def test_a_hypothesis_is_registered_before_it_is_tested_and_its_verdict_is_recorded(tmp_path: Path) -> None:
    key = bytes(range(32))
    lg = Ledger(tmp_path / "record", Signer(key))
    lg.genesis(chain_id=177, vault="0x" + "00" * 20, book="0x" + "00" * 20, policy_hash="00" * 32)
    trials = TrialLedger.open(tmp_path / "trials.jsonl")
    data = tmp_path / "2026-11-30.jsonl.gz"
    data.write_bytes(b"frames")
    frames = planted(5, 5)
    with pytest.raises(ValueError, match="not registered"):
        evaluate(H, frames, [data], lg, trials)
    assert register(lg, H) and not register(lg, H), "registered once; the same hypothesis again is not a new entry"
    assert replace(H, grid=H.grid[:-1]).id != H.id, "a changed grid is a new hypothesis"

    v = evaluate(H, frames, [data], lg, trials)
    assert v.outcome == "interim", "five days pass every condition, but the verdict is registered for seven"
    body = lg.entry(lg.count() - 1).body
    assert body["hypothesis"] == H.id and body["outcome"] == "interim"
    assert body["window"]["files"] == [data.name] and body["trialLedger"] == trials.ledger_hash()
    assert trials.n_trials() == len(H.grid), "every grid point is a counted trial"

    four_days = replace(H, judged_after_hours=96)
    assert register(lg, four_days) and four_days.id != H.id
    assert evaluate(four_days, frames, [data], lg, trials).outcome == "survived"
    assert verify_directory(lg.dir, Signer(key).public_key).ok
    lg.close()


def test_a_run_card_is_written_with_its_trials_and_named_in_the_verdict(tmp_path: Path) -> None:
    """PRD Q2: the run card holds the hypothesis as registered, the data, the costs, the trial count and how many runs
    of the hypothesis came before, and the overfitting checks; the verdict in the record names it by hash."""
    import json as _json

    from daruma_core.hashing import content_hash

    lg = Ledger(tmp_path / "record", Signer(bytes(range(32))))
    lg.genesis(chain_id=177, vault="0x" + "00" * 20, book="0x" + "00" * 20, policy_hash="00" * 32)
    trials = TrialLedger.open(tmp_path / "trials.jsonl")
    register(lg, H)
    runs = tmp_path / "runs"
    for n, day in enumerate(("2026-11-30", "2026-12-01")):
        data = tmp_path / f"{day}.jsonl.gz"
        data.write_bytes(day.encode())
        evaluate(H, planted(5, 5), [data], lg, trials, run_dir=runs)
        card_file = runs / f"{H.name}-{dataset_hash([data])[:12]}.json"
        card = _json.loads(card_file.read_text(encoding="utf-8"))
        body = lg.entry(lg.count() - 1).body
        assert body["runCard"] == content_hash(card)
        assert card["trials"]["thisRun"] == str(len(H.grid)) and card["trials"]["runsOfThisHypothesis"] == str(n + 1)
        assert card["hypothesis"]["id"] == H.id and card["data"]["files"] == [data.name]
        assert set(card["overfitting"]) == {"deflatedSharpe", "pbo", "dsrMin", "pboMax"}
    lg.close()


def test_no_decision_reads_a_price_recorded_after_it() -> None:
    """PRD Q2's look-ahead test: changing every price after a moment leaves every entry decided before it unchanged
    (timestamps kept, so exits land where they did)."""
    pts = series(planted(2, 7), "HSK", DECIMALS)
    base = trades(pts, 100, 300)
    for cut_index in (len(pts) // 4, len(pts) // 2, 3 * len(pts) // 4):
        cut = pts[cut_index].at_ms
        scrambled = pts[: cut_index + 1] + [
            replace(p, buy_out=p.buy_out * 3, sell_out=p.sell_out // 3, world_mid=p.world_mid * 2)
            for p in pts[cut_index + 1 :]
        ]
        again = trades(scrambled, 100, 300)
        assert [t.entry_ms for t in base if t.entry_ms <= cut] == [t.entry_ms for t in again if t.entry_ms <= cut]
