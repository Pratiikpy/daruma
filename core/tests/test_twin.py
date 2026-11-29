"""Z5 (PRD V6): the governed and the ungoverned twin on the recorded mainnet frames in ``evidence/raw/177``.

The ungoverned arm is the registered rule's own backtest, signal for signal; the governed arm is the same signals
through the real kernel against a paper vault whose facts pass every gate on a plain signal, so that what the kernel
changes is the kernel's doing; the band is reproducible by its seeds.
"""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path

import pytest

from daruma_core.analysis.twin import (
    PAPER_NAV,
    Paper,
    band,
    facts_at,
    grid_report,
    paper_mandate,
    signals,
)
from daruma_core.evidence.store import frames
from daruma_core.hypotheses.backtest import series, trades
from daruma_core.hypotheses.registry import DECIMALS, HYPOTHESES
from daruma_core.kernel.kernel import rule
from daruma_core.kernel.types import GateStatus, Proposal

RAW = Path(__file__).resolve().parents[2] / "evidence" / "raw" / "177"
HSK = next(h for h in HYPOTHESES if h.world == "HSK")


@pytest.fixture(scope="module")
def recorded() -> list[dict[str, object]]:
    out = [f for f in frames(RAW) if "pools" in f and "atMs" in f]
    if len(out) < 60:
        pytest.skip("fewer than an hour of recorded frames")
    return out


def _proposal(s, amount: int) -> Proposal:  # type: ignore[no-untyped-def]
    pool = next(p for p in s.frame["pools"] if p["world"] == "HSK")
    return Proposal(pool=pool["pool"], buy=True, amount_in=amount, prob_bps=6_000, edge_bps=int(-s.entry.gap_bps),
                    from_model=False, reason="test")  # fmt: skip


def test_the_ungoverned_arm_is_the_registered_rules_backtest_signal_for_signal(recorded) -> None:  # type: ignore[no-untyped-def]
    points = series(recorded, "HSK", DECIMALS)
    for threshold, hold in HSK.grid:
        r = grid_report(recorded, HSK, threshold, hold, seeds=10)
        raw = trades(points, threshold, hold)
        assert r.ungoverned.trades == len(raw)
        # the same returns: profit over 20 USDT spent is the backtest's net return
        for got, t in zip(r.ungoverned.returns, raw, strict=True):
            assert float(got / 20) == pytest.approx(t.ret, rel=1e-9, abs=1e-12)


def test_a_plain_signal_passes_every_gate_and_the_kernel_only_narrows_its_size(recorded) -> None:  # type: ignore[no-untyped-def]
    s = signals(recorded, HSK, 25, 1_800)[0]
    unit = 10**s.entry.quote_decimals
    paper = Paper(quote_balance=PAPER_NAV * unit, hwm=PAPER_NAV * unit)
    paper.roll(int(s.frame["atMs"]) // 1000)
    mandate = paper_mandate(int(s.frame["atMs"]) // 1000)
    r = rule(_proposal(s, s.entry.buy_in), facts_at(s, HSK, paper, mandate))
    # 20 USDT asked. Until 20 decisions have graded, the leash sizes at a fixed 5% of the vault: 5 USDT of 100; the
    # probation cap (20 USDT at a 50% tier: 10) and the loss ladder's cap (10) fire above it
    assert r.approved_amount_in == 5 * unit
    assert r.binding_gate == 11
    fired = {v.gate: v.ceiling for v in r.verdicts if v.status is GateStatus.FIRED}
    assert fired == {6: 10 * unit, 9: 10 * unit, 11: 5 * unit}
    assert all(v.status in (GateStatus.PASSED, GateStatus.FIRED) for v in r.verdicts)


def test_a_day_already_full_is_refused_by_the_frequency_gate(recorded) -> None:  # type: ignore[no-untyped-def]
    s = signals(recorded, HSK, 25, 300)[0]
    unit = 10**s.entry.quote_decimals
    paper = Paper(quote_balance=PAPER_NAV * unit, hwm=PAPER_NAV * unit)
    paper.roll(int(s.frame["atMs"]) // 1000)
    paper.day_trades = 10
    r = rule(_proposal(s, 5 * unit), facts_at(s, HSK, paper, paper_mandate(int(s.frame["atMs"]) // 1000)))
    assert r.approved_amount_in == 0
    assert r.binding_gate == 8


def test_the_governed_arm_never_trades_more_or_larger_than_the_ungoverned(recorded) -> None:  # type: ignore[no-untyped-def]
    for threshold, hold in HSK.grid:
        r = grid_report(recorded, HSK, threshold, hold, seeds=10)
        assert r.governed.trades + len(r.refusals) == r.signals
        assert r.governed.trades <= r.ungoverned.trades
        # every governed trade is at most the size asked, so its loss or gain is at most the ungoverned one's
        for g, u in zip(r.governed.returns, r.ungoverned.returns, strict=True):
            assert abs(g) <= abs(u) + Decimal("1e-9")
        assert r.prevented_loss >= 0 and r.forgone_gain >= 0


def test_the_band_is_reproducible_by_its_seeds(recorded) -> None:  # type: ignore[no-untyped-def]
    points = series(recorded, "HSK", DECIMALS)
    assert band(points, 5, 1_800, seeds=50) == band(points, 5, 1_800, seeds=50)
    lo, mid, hi = band(points, 5, 1_800, seeds=50) or (None, None, None)
    assert lo is not None and mid is not None and hi is not None and lo <= mid <= hi
    assert band(points, 0, 1_800, seeds=50) is None


def test_the_check_passes_on_the_view_it_wrote_and_fails_on_a_changed_figure(
    recorded, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:  # type: ignore[no-untyped-def]
    """Z6: the command the proof screen gives its visitors recomputes the twin and names what differs."""
    import json
    import shutil

    from daruma_core.analysis.__main__ import main

    evidence = tmp_path / "evidence"
    shutil.copytree(RAW, evidence / "raw" / "177")
    assert main(["twin", "--evidence", str(evidence), "--seeds", "20", "--check"]) == 1
    assert "no published view" in json.loads(capsys.readouterr().out)["error"]
    assert main(["twin", "--evidence", str(evidence), "--seeds", "20"]) == 0
    capsys.readouterr()
    assert main(["twin", "--evidence", str(evidence), "--seeds", "20", "--check"]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True
    view = evidence / "view" / "twin.json"
    v = json.loads(view.read_text(encoding="utf-8"))
    v["rows"][0]["governed"]["profit"] = "1.000000"
    view.write_text(json.dumps(v), encoding="utf-8")
    assert main(["twin", "--evidence", str(evidence), "--seeds", "20", "--check"]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and out["differences"][0]["field"] == "rows[0]"
    # a different seed count is a different band: the check says so
    assert main(["twin", "--evidence", str(evidence), "--seeds", "21", "--check"]) == 1
    fields = [d["field"] for d in json.loads(capsys.readouterr().out)["differences"]]
    assert "seeds" in fields
