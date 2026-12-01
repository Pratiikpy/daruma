"""Daruma's record: one append-only, hash-chained, signed log of everything the agent decided and did.

Copied from Horos (``core/ledger.py``, ``core/crypto.py``) and fitted to Daruma. The idea is Horos's, word for word: a
claim is worth exactly as much as it is hard to edit, so every entry hashes the one before it, nothing is ever updated
or deleted, and a correction is a new entry (``void``) that points at the old one. What changed, and why:

* **Every entry is signed**, anchors included, with Ed25519 over the entry's own hash.
* **The key is in the record, and the writer must hold it.** Entry 0 is ``genesis`` and publishes the public key, the
  chain, the vault and the book. A ledger opened with any other key refuses to write, and a key is never created for
  a ledger that already exists: losing the key stops the record, it never forks it.
* **One chain across days**, one file per UTC day: the first entry of a day links to the last of the day before (the
  governor's midnight defect, ``harvest/own-binance-governor.md`` section 8).
* **No rescan per append**: the head, the count and an index of every entry are read once at open.
* **Crash-safe.** A line is complete only with its newline. A trailing fragment (a crash mid-write, possibly inside a
  multi-byte character) is copied to ``<day>.jsonl.torn``, fsynced, and cut off at the last newline; nothing else in
  the file is rewritten. A write or fsync that fails is undone by truncating back to the size before it, and the
  ledger then refuses every further append until it is reopened.
* **One writer**, held by an operating-system lock for the life of the process (released by the system if the process
  dies), and refused for a second instance in the same process.
* **One form.** Every line must be exactly the canonical form of its own content, so the file is byte for byte what
  any verifier recomputes from; a line in any other form fails verification, signed or not.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sys
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import IO, Any

from nacl.exceptions import BadSignatureError
from nacl.signing import SigningKey, VerifyKey

from daruma_core.hashing import canonical_json

GENESIS_PREV = "0" * 64
KINDS = frozenset(
    {"genesis", "snapshot", "reference", "view", "plan", "ruling", "approval", "decision", "intent", "fill",
     "settlement", "anchor", "keeper", "safety", "hypothesis", "verdict", "void", "arbFacts", "arbRuling",
     "arbResult", "markout", "rule"}
)  # fmt: skip
_SEQ = re.compile(r"0|[1-9][0-9]*")
_HEX64 = re.compile(r"[0-9a-f]{64}")
_HEX128 = re.compile(r"[0-9a-f]{128}")
_AT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")


class LedgerError(RuntimeError):
    """A write the ledger refuses, or a ledger that cannot be opened for writing."""


def utcnow() -> str:
    """One timestamp form everywhere: UTC, to the second, suffixed Z."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def entry_hash(seq: int | str, kind: str, at: str, body: Any, prev: str) -> str:
    """The hash an entry is chained and signed by: position, time, kind, body and the previous hash."""
    return hashlib.sha256(canonical_json({"seq": seq, "kind": kind, "at": at, "body": body, "prev": prev})).hexdigest()


@dataclass(frozen=True)
class Entry:
    """One line of the ledger, and the text it was read from."""

    seq: int
    kind: str
    at: str
    body: dict[str, Any]
    prev: str
    hash: str
    sig: str
    raw: str = field(default="", compare=False, repr=False)

    def line(self) -> str:
        """The canonical form of this entry: what the file must hold, byte for byte."""
        return canonical_json(
            {"seq": self.seq, "kind": self.kind, "at": self.at, "body": self.body, "prev": self.prev,
             "hash": self.hash, "sig": self.sig}
        ).decode("utf-8")  # fmt: skip

    @staticmethod
    def parse(line: str) -> Entry:
        """An entry from one line. Raises ``ValueError`` for a line that is not a well-formed entry."""
        raw = json.loads(line)
        if not isinstance(raw, dict) or set(raw) != {"seq", "kind", "at", "body", "prev", "hash", "sig"}:
            raise ValueError("an entry has exactly the fields seq, kind, at, body, prev, hash and sig")
        seq = raw["seq"]
        if not isinstance(seq, str) or _SEQ.fullmatch(seq) is None:
            raise ValueError(f"seq {seq!r} is not a decimal string")
        if not isinstance(raw["body"], dict):
            raise ValueError("the body is not an object")
        for name in ("kind", "at", "prev", "hash", "sig"):
            if not isinstance(raw[name], str):
                raise ValueError(f"{name} is not a string")
        return Entry(int(seq), raw["kind"], raw["at"], raw["body"], raw["prev"], raw["hash"], raw["sig"], raw=line)


class Signer:
    """Ed25519 over an entry's hash."""

    def __init__(self, key: bytes) -> None:
        if len(key) != 32:
            raise LedgerError("an Ed25519 seed is 32 bytes")
        self._key = SigningKey(key)

    @staticmethod
    def load(path: Path) -> Signer:
        """The key in ``path``; it must exist. A ledger's key is never created implicitly."""
        if not path.exists():
            raise LedgerError(f"no signing key at {path}: a key is created once, with Signer.create")
        return Signer(bytes.fromhex(path.read_text(encoding="utf-8").strip()))

    @staticmethod
    def create(path: Path) -> Signer:
        """A new key, written to ``path``, which must not exist. Kept outside the repository."""
        key = SigningKey.generate()
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("x", encoding="utf-8") as fh:
            fh.write(bytes(key).hex())
        with contextlib.suppress(OSError, NotImplementedError):
            path.chmod(0o600)  # owner-only where the platform supports it
        return Signer(bytes(key))

    @property
    def public_key(self) -> str:
        return bytes(self._key.verify_key).hex()

    def sign(self, hash_hex: str) -> str:
        return self._key.sign(bytes.fromhex(hash_hex)).signature.hex()


def signature_ok(hash_hex: str, sig_hex: str, public_key_hex: str) -> bool:
    """Whether ``sig_hex`` is ``public_key_hex``'s Ed25519 signature over the hash's 32 bytes."""
    try:
        VerifyKey(bytes.fromhex(public_key_hex)).verify(bytes.fromhex(hash_hex), bytes.fromhex(sig_hex))
        return True
    except (BadSignatureError, ValueError):
        return False


# ------------------------------------------------------------------------------------------------ reading


def day_files(directory: Path) -> list[Path]:
    """The record's day files in order. A single file is a downloaded record (the site serves the day files joined into
    one, ``daruma-record.jsonl``) and is read as it is."""
    if directory.is_file():
        return [directory]
    return sorted(directory.glob("????-??-??.jsonl"))


@dataclass(frozen=True)
class Torn:
    """A trailing fragment with no newline: the tail of a write that never finished."""

    path: Path
    offset: int
    data: bytes


def read_lines(directory: Path) -> tuple[list[tuple[str, str]], list[Torn], list[str]]:
    """Every complete line of the record, read only: ``(file name, line)`` pairs, the torn tails, and any line that is
    not UTF-8. Never locks, never writes."""
    lines: list[tuple[str, str]] = []
    torn: list[Torn] = []
    bad: list[str] = []
    for path in day_files(directory):
        data = path.read_bytes()
        end = data.rfind(b"\n") + 1
        if end < len(data):
            torn.append(Torn(path, end, data[end:]))
        for n, chunk in enumerate(data[:end].split(b"\n")[:-1]):
            try:
                lines.append((path.name, chunk.decode("utf-8")))
            except UnicodeDecodeError:
                bad.append(f"{path.name} line {n + 1} is not UTF-8")
    return lines, torn, bad


def read_record(directory: Path) -> tuple[list[Entry], list[str]]:
    """The record's entries, read only, with a problem for each line that is not a well-formed entry. What a verifier
    with a downloaded copy runs; the writer's own state plays no part."""
    lines, torn, bad = read_lines(directory)
    problems = list(bad) + [f"{t.path.name}: an unfinished last line of {len(t.data)} bytes" for t in torn]
    entries: list[Entry] = []
    for name, line in lines:
        if not line:
            problems.append(f"{name}: an empty line")
            continue
        try:
            entries.append(Entry.parse(line))
        except (ValueError, KeyError) as error:
            problems.append(f"{name}: a line that is not an entry ({error})")
    return entries, problems


# ------------------------------------------------------------------------------------------------ the writer's lock

_HELD: set[str] = set()


class _OsLock:
    """An exclusive operating-system lock on a file, held while this object lives and released by the system if the
    process dies: no pid is trusted and no stale lock can be mistaken for a live one."""

    def __init__(self, path: Path) -> None:
        self.key = str(path.resolve())
        if self.key in _HELD:
            raise LedgerError("this process already holds this ledger")
        fh: IO[bytes] = path.open("a+b")
        try:
            if sys.platform == "win32":
                import msvcrt

                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            raise LedgerError("another process is writing this ledger") from None
        self.fh = fh
        _HELD.add(self.key)

    def release(self) -> None:
        if self.key not in _HELD:
            return
        try:
            if sys.platform == "win32":
                import msvcrt

                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
        finally:
            self.fh.close()
            _HELD.discard(self.key)


def _fsync_dir(directory: Path) -> None:
    """Make a file's creation or truncation durable where the platform allows it (Windows has no directory fsync)."""
    if sys.platform == "win32":
        return
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


# ------------------------------------------------------------------------------------------------ the ledger


class Ledger:
    """The record in a directory of daily JSONL files, one chain through all of them, one writer."""

    def __init__(self, directory: Path, signer: Signer, clock: Callable[[], str] = utcnow) -> None:
        self.dir = directory
        self.signer = signer
        self.clock = clock
        self.torn: list[str] = []
        self._broken: str | None = None
        self.dir.mkdir(parents=True, exist_ok=True)
        self._lock = _OsLock(self.dir / "ledger.lock")
        try:
            self._open()
        except BaseException:
            self._lock.release()
            raise

    def _open(self) -> None:
        lines, torn, bad = read_lines(self.dir)
        if bad:
            raise LedgerError(f"the record cannot be written to: {bad[0]}")
        for t in torn:
            self._set_aside(t)
        self._index: list[tuple[str, str, dict[str, Any]]] = []  # kind, hash, body
        self._head = GENESIS_PREV
        self._count = 0
        self._last_at = ""
        for name, line in lines:
            try:
                e = Entry.parse(line)
            except (ValueError, KeyError) as error:
                raise LedgerError(
                    f"the record cannot be written to: {name} holds a line that is not an entry"
                ) from error
            if e.seq != self._count or e.prev != self._head:
                raise LedgerError(f"the record cannot be written to: entry {e.seq} in {name} breaks the chain")
            self._index.append((e.kind, e.hash, e.body))
            self._head, self._count, self._last_at = e.hash, e.seq + 1, e.at
        if self._index:
            published = self._index[0][2].get("publicKey")
            if published != self.signer.public_key:
                raise LedgerError("the signing key is not the one this record's genesis entry published")

    def _set_aside(self, t: Torn) -> None:
        side = t.path.with_suffix(".jsonl.torn")
        with side.open("ab") as fh:
            fh.write(t.data + b"\n")
            fh.flush()
            os.fsync(fh.fileno())
        with t.path.open("r+b") as fh:
            fh.truncate(t.offset)
            fh.flush()
            os.fsync(fh.fileno())
        _fsync_dir(self.dir)
        self.torn.append(f"{t.path.name}: a torn last line of {len(t.data)} bytes was set aside in {side.name}")

    def close(self) -> None:
        self._lock.release()

    # ------------------------------------------------------------------------------------------------ reading

    def __iter__(self) -> Iterator[Entry]:
        entries, problems = read_record(self.dir)
        if problems:
            raise LedgerError(problems[0])
        return iter(entries)

    def files(self) -> list[Path]:
        return day_files(self.dir)

    def head(self) -> str:
        return self._head

    def count(self) -> int:
        return self._count

    def kind_of(self, seq: int) -> str:
        if not 0 <= seq < self._count:
            raise LedgerError(f"no entry {seq}")
        return self._index[seq][0]

    def body_of(self, seq: int) -> dict[str, Any]:
        if not 0 <= seq < self._count:
            raise LedgerError(f"no entry {seq}")
        return self._index[seq][2]

    def hash_of(self, seq: int) -> str:
        if not 0 <= seq < self._count:
            raise LedgerError(f"no entry {seq}")
        return self._index[seq][1]

    def entry(self, seq: int) -> Entry:
        for e in self:
            if e.seq == seq:
                return e
        raise LedgerError(f"no entry {seq}")

    # ------------------------------------------------------------------------------------------------ writing

    def append(self, kind: str, body: dict[str, Any]) -> Entry:
        """Add one entry, signed and on disk before it returns. The only way to write."""
        if self._broken is not None:
            raise LedgerError(f"the ledger refuses writes until it is reopened: {self._broken}")
        if kind not in KINDS:
            raise LedgerError(f"no entry kind {kind!r}")
        if (kind == "genesis") != (self._count == 0):
            raise LedgerError("the genesis entry is entry 0, and only entry 0")
        if kind == "genesis" and body.get("publicKey") != self.signer.public_key:
            raise LedgerError("the genesis entry publishes the writer's own key")
        at = self.clock()
        if _AT.fullmatch(at) is None:
            raise LedgerError(f"the time {at!r} is not in the record's form")
        if at < self._last_at:
            raise LedgerError(f"time ran backwards: {at} after {self._last_at}")
        seq, prev = self._count, self._head
        # the entry exactly as any reader will see it: integers as decimal strings, records as plain objects
        try:
            stored: dict[str, Any] = json.loads(canonical_json(body))
        except (TypeError, ValueError, UnicodeEncodeError) as error:
            raise LedgerError(f"the body has no canonical form: {error}") from error
        h = entry_hash(seq, kind, at, stored, prev)
        entry = Entry(seq, kind, at, stored, prev, h, self.signer.sign(h))
        text = entry.line()
        line = (text + "\n").encode("utf-8")
        path = self.dir / f"{at[:10]}.jsonl"
        created = not path.exists()
        size = 0 if created else path.stat().st_size
        try:
            with path.open("ab") as fh:
                fh.write(line)
                fh.flush()
                os.fsync(fh.fileno())  # an entry that is not on disk was never made
            if created:
                _fsync_dir(self.dir)
        except BaseException as error:
            self._broken = f"a write failed and was undone ({error})"
            with contextlib.suppress(OSError), path.open("r+b") as fh:
                fh.truncate(size)
                os.fsync(fh.fileno())
            raise LedgerError(self._broken) from error
        self._index.append((kind, h, stored))
        self._head, self._count, self._last_at = h, seq + 1, at
        return Entry(seq, kind, at, stored, prev, h, entry.sig, raw=text)

    def genesis(self, *, chain_id: int, vault: str, book: str, policy_hash: str) -> Entry:
        """Entry 0: who signs this record, and what it is the record of."""
        return self.append(
            "genesis",
            {"publicKey": self.signer.public_key, "chainId": chain_id, "vault": vault.lower(), "book": book.lower(),
             "policyHash": policy_hash, "hash": "sha256", "signature": "ed25519"},
        )  # fmt: skip

    def void(self, seq: int, reason: str) -> Entry:
        """Withdraw an entry, on the record: the original stays exactly as written, beside the reason."""
        if not 0 < seq < self._count:
            raise LedgerError(f"no entry {seq} to void")
        return self.append("void", {"voids": seq, "reason": reason})


# ------------------------------------------------------------------------------------------------ verification


@dataclass(frozen=True)
class Verdict:
    ok: bool
    head: str
    count: int
    problems: tuple[str, ...]


def verify(entries: list[Entry], expect_public_key: str | None = None) -> Verdict:
    """Recompute the chain from its own contents and check every signature against the genesis key.

    Per entry: the line is the canonical form of its content (when the line is known); the sequence; the link; the
    hash, recomputed from the content (Horos's lesson: a signature checked against a stored digest proves only that
    somebody signed something); the signature over it under the genesis key, which must be the expected key when one
    is given; time never running backwards. Never raises: whatever cannot be read is a problem at its entry."""
    problems: list[str] = []
    if not entries:
        return Verdict(True, GENESIS_PREV, 0, ())
    first = entries[0]
    key = str(first.body.get("publicKey", "")) if first.kind == "genesis" else ""
    if first.kind != "genesis" or _HEX64.fullmatch(key) is None:
        problems.append("entry 0 is not a genesis entry with a public key")
    if expect_public_key is not None and key != expect_public_key:
        problems.append(f"the genesis key {key[:16]} is not the expected {expect_public_key[:16]}")
    prev, last_at = GENESIS_PREV, ""
    for i, e in enumerate(entries):
        try:
            if e.raw and e.raw != e.line():
                problems.append(f"entry {i}: the line is not in the record's canonical form")
            if e.seq != i:
                problems.append(f"entry {i}: seq is {e.seq}, expected {i}")
            if e.prev != prev:
                problems.append(f"entry {i}: prev does not chain to the entry before it")
            if e.kind not in KINDS:
                problems.append(f"entry {i}: unknown kind {e.kind!r}")
            if _AT.fullmatch(e.at) is None or e.at < last_at:
                problems.append(f"entry {i}: its time {e.at!r} is malformed or earlier than the entry before it")
            if _HEX64.fullmatch(e.hash) is None or _HEX128.fullmatch(e.sig) is None:
                problems.append(f"entry {i}: its hash or signature is not lower-case hex of the right length")
            elif entry_hash(e.seq, e.kind, e.at, e.body, e.prev) != e.hash:
                problems.append(f"entry {i}: its hash does not match its contents")
            elif not key or not signature_ok(e.hash, e.sig, key):
                problems.append(f"entry {i}: the signature does not verify against the genesis key")
            if i > 0 and e.kind == "genesis":
                problems.append(f"entry {i}: a second genesis entry")
        except (TypeError, ValueError, UnicodeEncodeError) as error:
            problems.append(f"entry {i}: it cannot be read ({error})")
        prev = e.hash
        if _AT.fullmatch(e.at) is not None:
            last_at = max(last_at, e.at)
    return Verdict(not problems, prev, len(entries), tuple(problems))


def verify_directory(directory: Path, expect_public_key: str | None = None) -> Verdict:
    """Verify a downloaded record as it is on disk, read only."""
    entries, read_problems = read_record(directory)
    v = verify(entries, expect_public_key)
    problems = tuple(read_problems) + v.problems
    return Verdict(not problems, v.head, v.count, problems)
