"""The token safety verdict (PRD P11) the kernel's listing gate reads, from the gateway's fork simulator.

The gateway buys, passes on and sells a pool's asset on a fork of the chain (``gateway/src/sim/tokenSafety.ts``) and
serves the verdict at ``GET /v1/pools/:pool/safety``. Here it is read, checked against the chain (the asset the vault
lists for the pool, and the asset's code at the block the kernel rules on, which must be the code that was tested),
and turned into the one fact the kernel takes: whether the asset is certified. A verdict that is not safe, is for
another token, or was made on other code certifies nothing.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any

from eth_hash.auto import keccak

from daruma_core.chain.reader import Block, Rpc, block_param
from daruma_core.ledger.recorder import Recorder

CHECK_TIMEOUT_S = 600.0
"""A first check forks the chain and runs several trades on it, which takes a minute or two."""


class SafetyError(RuntimeError):
    pass


@dataclass(frozen=True)
class Certificate:
    certified: bool
    why: str
    safety: dict[str, Any]
    """The verdict as the gateway gave it: the fork block, every vector's amounts, the reasons."""


def fetch(gateway: str, token: str, pool: str, timeout_s: float = CHECK_TIMEOUT_S) -> dict[str, Any]:
    """The gateway's verdict for ``pool``'s asset."""
    headers = {"authorization": f"Bearer {token}", "user-agent": "daruma-core/0.1"}
    req = urllib.request.Request(f"{gateway}/v1/pools/{pool}/safety", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as res:
            body = json.loads(res.read())
    except urllib.error.HTTPError as error:
        raise SafetyError(f"HTTP {error.code}: {error.read()[:300].decode('utf-8', 'replace')}") from error
    except (OSError, ValueError) as error:
        raise SafetyError(str(error)) from error
    safety = body.get("safety") if isinstance(body, dict) else None
    if not isinstance(safety, dict):
        raise SafetyError("the gateway's answer holds no verdict")
    return safety


MAX_AGE_BLOCKS = 10_800
"""Six hours of two-second blocks: the gateway's own time to live for a verdict (``safetyCache.ts`` ``TTL_MS``)."""
ACCEPTED_CONTROLS = frozenset({"none", "standard-bridge"})
"""No owner, pause switch or proxy; or only the OP Stack's standard bridge, as every bridged token on HSK Chain has."""


def code_hash(rpc: Rpc, token: str, implementation: str | None, block: Block) -> str:
    """The hash a verdict pins: the token's code, followed by its implementation's when it is a proxy."""
    code = bytes.fromhex(str(rpc.request("eth_getCode", [token, block_param(block)]))[2:])
    if implementation is not None:
        code += bytes.fromhex(str(rpc.request("eth_getCode", [implementation, block_param(block)]))[2:])
    return "0x" + keccak(code).hex()


def certify(rpc: Rpc, safety: dict[str, Any], asset: str, pool: str, quote: str, chain_id: int, block: Block,
            block_number: int) -> Certificate:  # fmt: skip
    """Whether ``safety`` certifies ``asset`` for trading in ``pool`` at ``block``: a conclusive, safe verdict for this
    chain, token, pool and quote token, no older than ``MAX_AGE_BLOCKS``, on the code the token has now, and with no
    control that could change the token without changing its code."""

    def no(why: str) -> Certificate:
        return Certificate(False, why, safety)

    if int(safety.get("chainId", -1)) != chain_id:
        return no(f"the verdict is for chain {safety.get('chainId')}")
    if str(safety.get("token", "")).lower() != asset.lower():
        return no(f"the verdict is for {safety.get('token')}, not {asset}")
    if str(safety.get("pool", "")).lower() != pool.lower():
        return no(f"the verdict was made on the pool {safety.get('pool')}, not {pool}")
    if str(safety.get("quoteToken", "")).lower() != quote.lower():
        return no(f"the verdict traded against {safety.get('quoteToken')}, not the vault's quote token")
    if safety.get("conclusive") is not True:
        return no("the check could not finish, so it is no verdict either way")
    age = block_number - int(safety.get("forkBlock", 0))
    if not 0 <= age <= MAX_AGE_BLOCKS:
        return no(f"the verdict was made {age} blocks before this one; at most {MAX_AGE_BLOCKS} are accepted")
    controls = safety.get("controls") or {}
    if controls.get("verdict") not in ACCEPTED_CONTROLS:
        return no(f"the token can be changed without changing its code: {controls.get('why', 'unknown controls')}")
    if code_hash(rpc, asset, controls.get("implementation"), block) != str(safety.get("tokenCodeHash", "")).lower():
        return no("the token's code is not the code that was tested")
    if safety.get("safe") is not True:
        reasons = "; ".join(str(r) for r in safety.get("reasons", [])) or "no reason given"
        return no(f"the token failed the safety check: {reasons}")
    return Certificate(True, f"bought, passed on, held and sold on a fork at block {safety.get('forkBlock')}", safety)


def certificate(gateway: str, token: str, rpc: Rpc, recorder: Recorder | None, *, asset: str, pool: str, quote: str,
                chain_id: int, block: Block, block_number: int,
                verdict: dict[str, Any] | None = None) -> Certificate:  # fmt: skip
    """The kernel's ``token_certified`` fact for ``pool``'s asset at ``block``, recorded with its evidence. It fails
    closed: a gateway that cannot be reached, or an answer that is not a verdict, certifies nothing. ``verdict`` is one
    already fetched: a caller fetches it before pinning ``block``, because a first check forks at the head of its own
    time and can take minutes, which would leave it newer than a block pinned before it (B8, 2026-12-01)."""
    try:
        safety = verdict if verdict is not None else fetch(gateway, token, pool)
    except SafetyError as error:
        return Certificate(False, f"the safety check could not be read: {error}", {})
    cert = certify(rpc, safety, asset, pool, quote, chain_id, block, block_number)
    if recorder is not None:
        recorder.safety(safety, cert.certified, cert.why)
    return cert
