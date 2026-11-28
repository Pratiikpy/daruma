"""Where frames are kept. While a UTC day is open its frames go to a gzip file, each frame its own gzip member, so a
crash can tear at most the frame being written and every frame before it stays readable. A closed day is compacted into
one xz file (about half the size: frames a minute apart share most of their order books, and gzip's window is smaller
than a frame), written aside and renamed into place, so the day is never half compacted. A manifest beside each day
holds its file's SHA-256 and frame count; a gap (two frames further apart than twice the cadence) is recorded as a gap
line, never filled.

The reader streams the files in order and reports what it could not read, rather than dropping it silently (the
weakness of the PaperPit reader this is adapted from, `harvest/own-PaperPit.md` 3.4).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import lzma
import os
import zlib
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from daruma_core.hashing import canonical_json, content_hash


def day_of(at_ms: int) -> str:
    return datetime.fromtimestamp(at_ms / 1000, UTC).strftime("%Y-%m-%d")


@dataclass
class Store:
    root: Path
    chain_id: int
    cadence_s: int
    last_ms: int | None = None

    @property
    def directory(self) -> Path:
        return self.root / str(self.chain_id)

    def path(self, day: str) -> Path:
        return self.directory / f"{day}.jsonl.gz"

    def _append(self, day: str, record: dict[str, Any]) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        line = canonical_json(record) + b"\n"
        with self.path(day).open("ab") as f:
            f.write(gzip.compress(line))
            f.flush()

    def write(self, frame: dict[str, Any]) -> None:
        """Append ``frame``, a gap marker first when the series broke, and refresh the day's manifest."""
        at = int(frame["atMs"])
        if self.last_ms is None:
            self.last_ms = self._last_on_disk(day_of(at))
        day = day_of(at)
        if self.last_ms is not None and at - self.last_ms > 2 * self.cadence_s * 1000:
            self._append(day, {"gap": {"fromMs": self.last_ms, "toMs": at}})
        self._append(day, frame)
        self.last_ms = at
        self.manifest(day)
        for open_day in self.directory.glob("*.jsonl.gz"):
            if open_day.name.split(".")[0] < day:
                self.compact(open_day.name.split(".")[0])

    def compact(self, day: str) -> Path:
        """Rewrite a closed day as one xz stream, checked to read back the same records before the gzip is removed."""
        src = self.path(day)
        before = read_day(src)
        dst = self.directory / f"{day}.jsonl.xz"
        tmp = dst.with_suffix(".xz.tmp")
        body = b"".join(canonical_json(r) + b"\n" for r in before.records)
        with tmp.open("wb") as f:
            f.write(lzma.compress(body, preset=9))
            f.flush()
            os.fsync(f.fileno())
        if read_day(tmp).records != before.records:
            tmp.unlink()
            raise OSError(f"{day} did not read back the same after compaction")
        os.replace(tmp, dst)
        src.unlink()
        self.manifest(day)
        return dst

    def _last_on_disk(self, day: str) -> int | None:
        last = None
        for rec in read_day(self.path(day)).records:
            if "atMs" in rec:
                last = int(rec["atMs"])
        return last

    def manifest(self, day: str) -> dict[str, Any]:
        xz = self.directory / f"{day}.jsonl.xz"
        path = xz if xz.exists() else self.path(day)
        result = read_day(path)
        m = {"file": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
             "frames": sum(1 for r in result.records if "atMs" in r),
             "gaps": sum(1 for r in result.records if "gap" in r), "unreadable": result.unreadable,
             "cadenceS": self.cadence_s, "chainId": self.chain_id}  # fmt: skip
        (self.directory / f"{day}.manifest.json").write_text(json.dumps(m, indent=2) + "\n", encoding="utf-8",
                                                               newline="\n")  # fmt: skip
        return m


@dataclass
class Read:
    records: list[dict[str, Any]] = field(default_factory=list)
    unreadable: int = 0
    """Lines or a torn last member that could not be read: counted, never silently dropped."""


def _members(data: bytes) -> Iterator[bytes | None]:
    """Each gzip member's content; ``None`` for a member that is torn or corrupt (it ends the file)."""
    while data:
        d = zlib.decompressobj(16 + zlib.MAX_WBITS)
        try:
            out = d.decompress(data)
        except zlib.error:
            yield None
            return
        if not d.eof:
            yield None
            return
        yield out
        data = d.unused_data


def read_day(path: Path) -> Read:
    out = Read()
    if not path.exists():
        return out
    data = path.read_bytes()
    if path.name.endswith((".xz", ".xz.tmp")):
        try:
            members: list[bytes | None] = [lzma.decompress(data)]
        except lzma.LZMAError:
            members = [None]
    else:
        members = list(_members(data))
    for member in members:
        if member is None:
            out.unreadable += 1
            continue
        for line in member.decode("utf-8", "replace").splitlines():
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                out.unreadable += 1
                continue
            if not isinstance(rec, dict):
                out.unreadable += 1
                continue
            if "atMs" in rec and rec.get("hash") != content_hash({k: v for k, v in rec.items() if k != "hash"}):
                out.unreadable += 1
                continue
            out.records.append(rec)
    return out


def frames(directory: Path) -> Iterator[dict[str, Any]]:
    """Every frame and gap marker under ``directory``, day by day, in order; each day's unreadable count is yielded
    as a ``{"unreadable": n, "day": ...}`` record when it is not zero."""
    for path in sorted([*directory.glob("*.jsonl.gz"), *directory.glob("*.jsonl.xz")], key=lambda p: p.name):
        result = read_day(path)
        yield from result.records
        if result.unreadable:
            yield {"unreadable": result.unreadable, "day": path.name.split(".")[0]}
