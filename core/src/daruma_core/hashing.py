"""Canonical JSON and SHA-256: the one definition of "the same content" in Daruma's core.

The kernel's rulings, the approvals, the ledger and the browser verifier all hash content and must agree byte for
byte, so they all call this module. Copied from t2-sentiment-agent (`hashing.py`) and fitted to a core whose records
are frozen dataclasses and whose amounts are token base units:

* A dataclass: its fields, by name, recursively.
* An ``int`` (never a ``bool``): its decimal string. On-chain amounts exceed 2**53, which a browser's ``JSON.parse``
  cannot hold exactly; writing every integer as a string keeps the form identical in Python and JavaScript.
* ``Decimal``: ``str(value)``, exactly as written (``Decimal("0.10")`` stays ``"0.10"``).
* ``datetime``: timezone-aware only (a naive one is refused), in UTC, ``2026-09-23T13:00:00Z`` (microseconds only when
  non-zero). ``date``: ``YYYY-MM-DD``.
* ``Enum``: its value. Mapping keys: strings, enum values, or other scalars as ``str(key)``; two keys that collapse to
  one string are refused.
* ``list`` and ``tuple``: JSON arrays. ``set`` and ``frozenset`` are refused, having no order.
* ``float``: refused. A ruling or an approval holds exact integers and decimals; a float in a hashed record is a
  defect upstream.

Then ``json.dumps`` with sorted keys, no whitespace, ``ensure_ascii=False``, UTF-8.
"""

import dataclasses
import hashlib
import json
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from enum import Enum
from typing import Any

HASH_HEX_LENGTH = 64
ZERO_HASH = "0" * HASH_HEX_LENGTH
"""``prev_hash`` of the genesis event."""


def _key(key: Any) -> str:
    if isinstance(key, Enum):
        return str(key.value)
    return str(key)


def _plain(value: Any) -> Any:
    """Reduce a value to JSON-native types, deterministically."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        # read the stored values directly: a hash is not a use of a field (tests/test_invariants.py counts uses)
        return {f.name: _plain(object.__getattribute__(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        raise TypeError("floats have no exact canonical form here; use int base units or Decimal")
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("naive datetimes cannot be hashed; use timezone-aware UTC")
        utc = value.astimezone(UTC)
        text = utc.strftime("%Y-%m-%dT%H:%M:%S")
        return f"{text}.{utc.microsecond:06d}Z" if utc.microsecond else f"{text}Z"
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, timedelta):
        raise TypeError("timedelta has no canonical form here; hash its total seconds instead")
    if isinstance(value, (set, frozenset)):
        raise TypeError("sets have no order and cannot be hashed canonically; sort them first")
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for k, v in value.items():
            key = _key(k)
            if key in out:
                raise ValueError(f"two mapping keys canonicalise to the same string {key!r}")
            out[key] = _plain(v)
        return out
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray)):
        return [_plain(v) for v in value]
    return value


def canonical_json(value: Any) -> bytes:
    """The canonical byte form of ``value``."""
    return json.dumps(
        _plain(value),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    """Full 64-character hex digest. Never truncated for chain links."""
    return hashlib.sha256(data).hexdigest()


def content_hash(value: Any) -> str:
    """``sha256_hex(canonical_json(value))``."""
    return sha256_hex(canonical_json(value))


__all__ = ["HASH_HEX_LENGTH", "ZERO_HASH", "canonical_json", "content_hash", "sha256_hex"]
