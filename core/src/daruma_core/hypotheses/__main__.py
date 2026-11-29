"""``python -m daruma_core.hypotheses``: register Daruma's hypotheses, and test them on the recorded frames.

    register        write every hypothesis not yet in the record (``evidence/registry/record``)
    test            run every registered hypothesis on every recorded frame, record each verdict and write its run
                    card (``evidence/registry/runs``)
    show            the latest verdict of each hypothesis, as recorded

The record is signed with the research key (``--seed-file``, ``RESEARCH_SEED=<64 hex>``). The trial ledger beside it
counts every grid point of every run.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from daruma_core.deploy.__main__ import _key_file
from daruma_core.evidence.store import frames as recorded
from daruma_core.hypotheses.registry import HYPOTHESES, evaluate, register
from daruma_core.ledger.chain import Ledger, Signer
from daruma_core.validation.trial_ledger import TrialLedger

HERE = Path(__file__).resolve()
EVIDENCE = HERE.parents[4] / "evidence"


def _ledger(directory: Path, seed_file: Path) -> Ledger:
    seed = bytes.fromhex(_key_file(seed_file)["RESEARCH_SEED"])
    lg = Ledger(directory, Signer(seed))
    if lg.count() == 0:
        lg.genesis(chain_id=177, vault="0x" + "00" * 20, book="0x" + "00" * 20, policy_hash="00" * 32)
    return lg


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m daruma_core.hypotheses", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    ap.add_argument("cmd", choices=["register", "test", "show"])
    ap.add_argument("--seed-file", type=Path, required=True)
    ap.add_argument("--evidence", type=Path, default=EVIDENCE)
    a = ap.parse_args(argv)
    lg = _ledger(a.evidence / "registry" / "record", a.seed_file)
    try:
        if a.cmd == "register":
            for h in HYPOTHESES:
                print(f"{h.name}: {'registered' if register(lg, h) else 'already registered'} ({h.id[:16]})")
        elif a.cmd == "test":
            raw = a.evidence / "raw" / "177"
            files = sorted([*raw.glob("*.jsonl.gz"), *raw.glob("*.jsonl.xz")])
            frames = list(recorded(raw))
            trials = TrialLedger.open(a.evidence / "registry" / "trials.jsonl")
            for h in HYPOTHESES:
                v = evaluate(h, frames, files, lg, trials, run_dir=a.evidence / "registry" / "runs")
                print(f"{h.name}: {v.outcome}: {'; '.join(v.reasons) or 'every kill condition passed'}")
        else:
            latest: dict[str, dict[str, object]] = {}
            for i in range(lg.count()):
                e = lg.entry(i)
                if e.kind == "verdict":
                    latest[str(e.body["name"])] = e.body
            for name, body in latest.items():
                print(f"{name}: {body['outcome']} ({'; '.join(map(str, body['reasons']))})")  # type: ignore[call-overload]
    finally:
        lg.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
