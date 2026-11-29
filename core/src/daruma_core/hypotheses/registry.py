"""Daruma's trading hypotheses, declared before they are tested (PRD T2').

Each is written into a signed record (ledger kind ``hypothesis``) with its statement, rule, grid and kill conditions,
and its trials are counted in the hash-chained trial ledger, before any test runs. A hypothesis is identified by the
hash of everything it states: changing a word or a grid point makes a new hypothesis, registered again, and the old
one keeps its record. The verdicts (kind ``verdict``) name the hypothesis by that hash and the data by its files'
SHA-256, so a reader can rerun the test on exactly what it ran on.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import asdict, dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np

from daruma_core.hashing import canonical_json, content_hash
from daruma_core.hypotheses.backtest import DSR_MIN, GAS_PER_SWAP, MIN_TRADES, PBO_MAX, Verdict, judge, series
from daruma_core.ledger.chain import Ledger
from daruma_core.validation.trial_ledger import ResearchFamily, TrialLedger

THRESHOLDS = (25, 50, 100, 150)
HOLDS = (300, 1_800, 3_600)
JUDGED_AFTER_HOURS = 168
DECIMALS = {"HSK": (6, 18), "ETH": (6, 18), "BTC": (6, 8)}
"""USDT's decimals and the asset's, on mainnet (research/hsk/HSK_FACTS.md)."""


@dataclass(frozen=True)
class Hypothesis:
    name: str
    statement: str
    world: str
    grid: tuple[tuple[int, int], ...]
    kill: tuple[str, ...]
    judged_after_hours: int = JUDGED_AFTER_HOURS
    """The length of recording the verdict is final on. Rerunning on a growing record and stopping at the first pass
    would bias it towards survival, so a pass on a shorter record is recorded as ``interim``. A kill stands at once:
    stopping early in that direction only makes the test stricter."""

    @property
    def id(self) -> str:
        return content_hash(asdict(self))


def _below_world(world: str) -> Hypothesis:
    return Hypothesis(
        name=f"below-world-{world.lower()}",
        statement=(
            f"When HSKSwap's executable price to buy {world} with 20 USDT is at least a threshold below the "
            f"world price, buying and holding for a set time returns more than the pool's fees, its price "
            f"impact and gas."
        ),
        world=world,
        grid=tuple((t, h) for t in THRESHOLDS for h in HOLDS),
        kill=(
            f"fewer than {MIN_TRADES} trades on the best grid point: insufficient data, no verdict",
            "the best grid point's mean net return is not above zero",
            f"its deflated Sharpe probability across every grid point is below {DSR_MIN}",
            f"its probability of backtest overfitting (CSCV) is above {PBO_MAX}",
            f"a pass on fewer than {JUDGED_AFTER_HOURS} hours of recording is interim, not survival",
        ),
    )


HYPOTHESES = (_below_world("HSK"), _below_world("ETH"), _below_world("BTC"))


def family(h: Hypothesis, dataset_hash: str) -> ResearchFamily:
    code = hashlib.sha256(Path(__file__).with_name("backtest.py").read_bytes()).hexdigest()
    return ResearchFamily(boundary=h.name, dataset_hash=dataset_hash, code_hash=code,
                          cost_model_hash=content_hash({"gasPerSwap": 150_000, "fees": "inside the recorded quotes"}),
                          objective="annualised_sharpe_net_of_fees_and_gas", universe=(h.world,),
                          split_spec="CSCV over hourly returns")  # fmt: skip


def registered(ledger: Ledger) -> set[str]:
    return {str(ledger.entry(i).body["id"]) for i in range(ledger.count()) if ledger.entry(i).kind == "hypothesis"}


def register(ledger: Ledger, h: Hypothesis) -> bool:
    """Write ``h`` into the record unless it is there already; whether it was written now."""
    if h.id in registered(ledger):
        return False
    ledger.append("hypothesis", {"id": h.id, **asdict(h)})
    return True


def dataset_hash(files: list[Path]) -> str:
    return content_hash({p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(files)})


def _exact(v: Any) -> Any:
    """The verdict's numbers in a form the record can hold exactly: floats as decimals, non-finite ones as text."""
    if isinstance(v, np.generic):
        v = v.item()
    if isinstance(v, float):
        return Decimal(repr(v)) if math.isfinite(v) else repr(v)
    if isinstance(v, dict):
        return {str(k): _exact(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_exact(x) for x in v]
    return v


def run_card(h: Hypothesis, verdict: Verdict, trials: TrialLedger, family_hash: str) -> dict[str, Any]:
    """PRD Q2: everything a reader needs to judge one test run, in one document: the hypothesis as registered, the data
    it ran on, the cost model, how many trials it took and how many runs of this hypothesis came before, and the
    overfitting checks with the verdict."""
    runs = [f for f in trials.families.values() if f.get("boundary") == h.name]
    return {
        "hypothesis": {"id": h.id, **asdict(h)},
        "data": verdict.window,
        "costs": {
            "gasPerSwap": GAS_PER_SWAP,
            "fees": "inside the recorded quotes at the trading size",
            "worldPrice": "the fused reference, as recorded in each frame",
        },
        "trials": {
            "thisRun": trials.n_trials(family_hash=family_hash),
            "familyHash": family_hash,
            "runsOfThisHypothesis": len(runs),
            "trialLedgerHead": trials.ledger_hash(),
        },
        "best": verdict.best,
        "overfitting": {"deflatedSharpe": verdict.dsr, "pbo": verdict.pbo, "dsrMin": DSR_MIN, "pboMax": PBO_MAX},
        "outcome": verdict.outcome,
        "reasons": verdict.reasons,
        "code": family(h, verdict.window.get("dataset", "")).code_hash,
    }


def evaluate(h: Hypothesis, frames: list[dict[str, Any]], files: list[Path], ledger: Ledger,
             trials: TrialLedger, run_dir: Path | None = None) -> Verdict:  # fmt: skip
    """Run ``h`` on the frames, count every grid point as a trial, and record the verdict. ``h`` must be registered."""
    if h.id not in registered(ledger):
        raise ValueError(f"{h.name} is not registered: a hypothesis is registered before it is tested")
    data = dataset_hash(files)
    fam = trials.register_family(family(h, data))
    points = series(frames, h.world, DECIMALS)
    verdict = judge(h.name, points, list(h.grid))
    hours = (points[-1].at_ms - points[0].at_ms) / 3_600_000 if len(points) > 1 else 0.0
    if verdict.outcome == "survived" and hours < h.judged_after_hours:
        verdict.outcome = "interim"
        verdict.reasons = [f"every kill condition passed on {hours:.1f} hours of recording; the verdict is final after "
                           f"{h.judged_after_hours}"]  # fmt: skip
    for t in verdict.trials:
        with trials.trial({"thresholdBps": t["thresholdBps"], "holdS": t["holdS"]}, family_hash=fam) as handle:
            handle.record(objective=float(t["sharpeAnnual"]), trades=int(t["trades"]))
    verdict.window = {**verdict.window, "dataset": data, "files": sorted(p.name for p in files)}
    card = _exact(run_card(h, verdict, trials, fam))
    card_hash = content_hash(card)
    if run_dir is not None:
        run_dir.mkdir(parents=True, exist_ok=True)
        path = run_dir / f"{h.name}-{data[:12]}.json"
        path.write_text(canonical_json(card).decode("utf-8") + "\n", encoding="utf-8", newline="\n")
    ledger.append("verdict", _exact({"hypothesis": h.id, "name": h.name, "outcome": verdict.outcome,
                              "reasons": verdict.reasons, "best": verdict.best, "trials": verdict.trials,
                              "dsr": verdict.dsr, "pbo": verdict.pbo, "window": verdict.window,
                              "trialLedger": trials.ledger_hash(), "runCard": card_hash}))  # fmt: skip
    return verdict
