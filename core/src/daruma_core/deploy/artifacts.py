"""What the chain holds against what the compiler produced, byte for byte.

A deployed contract's code is its compiled runtime code with two kinds of holes filled: each linked library's address
(the artifact's ``linkReferences``) and each immutable value (``immutableReferences``), written by the constructor. The
check fills the links with the libraries the deploy recorded, takes the immutables from the chain (the vault's are
read back separately through its getters), and requires every other byte to match. Under the IR pipeline a library
holds its own address as the immutable ``library_deploy_address``, which must equal the address it lives at: a
library deployed somewhere else, or code that is not the library, fails.

``compiled_hash`` is the code with every hole zeroed: the same on any chain for the same source and settings, which is
how testnet and mainnet are shown to run the same contracts.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from eth_hash.auto import keccak

SELF_ADDRESS = "library_deploy_address"
PLACEHOLDER = re.compile(r"__\$[0-9a-f]{34}\$__")


class ArtifactError(RuntimeError):
    pass


@dataclass(frozen=True)
class Artifact:
    name: str
    """``path/File.sol:Name``, as forge names a contract."""
    runtime: bytes
    links: dict[str, list[tuple[int, int]]]
    """``path/File.sol:Library`` to the (start, length) ranges where its address is written."""
    immutables: dict[str, list[tuple[int, int]]]
    compiler: str
    settings: dict[str, object]
    creation: bytes = b""
    """The creation code: what a deploy transaction must carry, before its constructor arguments."""
    creation_links: dict[str, list[tuple[int, int]]] | None = None
    constructor: list[dict[str, Any]] | None = None
    """The constructor's ABI inputs."""


def load(out_dir: Path, source: str, name: str) -> Artifact:
    """The artifact forge wrote for ``source`` (for example ``src/MandateVault.sol``) and contract ``name``."""
    path = out_dir / Path(source).name / f"{name}.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        code = data["deployedBytecode"]
        # an unlinked library reference is written as a 40-character placeholder: zero it, the links are filled later
        runtime = bytes.fromhex(PLACEHOLDER.sub("0" * 40, code["object"].removeprefix("0x")))
    except (OSError, KeyError, ValueError) as error:
        raise ArtifactError(f"{path}: not a compiled artifact: {error}") from error
    links = {
        f"{file}:{lib}": [(int(r["start"]), int(r["length"])) for r in ranges]
        for file, libs in code.get("linkReferences", {}).items()
        for lib, ranges in libs.items()
    }
    immutables = {
        str(k): [(int(r["start"]), int(r["length"])) for r in v] for k, v in code.get("immutableReferences", {}).items()
    }
    made = data.get("bytecode", {})
    try:
        creation = bytes.fromhex(PLACEHOLDER.sub("0" * 40, made.get("object", "0x").removeprefix("0x")))
    except ValueError as error:
        raise ArtifactError(f"{path}: the creation code is not hex: {error}") from error
    creation_links = {
        f"{file}:{lib}": [(int(r["start"]), int(r["length"])) for r in ranges]
        for file, libs in made.get("linkReferences", {}).items()
        for lib, ranges in libs.items()
    }
    ctor: dict[str, Any] = next((x for x in data.get("abi", []) if x.get("type") == "constructor"), {"inputs": []})
    meta = data.get("metadata", {})
    settings = meta.get("settings", {})
    picked = {k: settings.get(k) for k in ("optimizer", "viaIR", "evmVersion")}
    version = str(meta.get("compiler", {}).get("version"))
    return Artifact(f"{source}:{name}", runtime, links, immutables, version, picked, creation, creation_links,
                    list(ctor["inputs"]))  # fmt: skip


def _addr(a: str) -> bytes:
    raw = bytes.fromhex(a.removeprefix("0x"))
    if len(raw) != 20:
        raise ArtifactError(f"{a} is not an address")
    return raw


def linked(art: Artifact, libraries: dict[str, str]) -> bytearray:
    """The runtime code with every link filled by the recorded library addresses."""
    code = bytearray(art.runtime)
    for lib, ranges in art.links.items():
        if lib not in libraries:
            raise ArtifactError(f"{art.name} links {lib}, which the deploy did not record")
        for start, length in ranges:
            code[start : start + length] = _addr(libraries[lib])[-length:]
    return code


def mismatches(art: Artifact, onchain: bytes, libraries: dict[str, str], own: str) -> list[str]:
    """Every way ``onchain`` (the code at ``own``) differs from the artifact; empty when it is the artifact."""
    if not onchain:
        return [f"{art.name}: no code at {own}"]
    expect = linked(art, libraries)
    if len(onchain) != len(expect):
        return [f"{art.name}: {len(onchain)} bytes on chain, {len(expect)} compiled"]
    problems: list[str] = []
    for key, ranges in art.immutables.items():
        for start, length in ranges:
            value = onchain[start : start + length]
            if key == SELF_ADDRESS and value[-20:] != _addr(own):
                problems.append(f"{art.name}: holds 0x{value[-20:].hex()} as its own address, but lives at {own}")
            expect[start : start + length] = value
    if bytes(expect) != onchain:
        first = next(i for i, (a, b) in enumerate(zip(expect, onchain, strict=True)) if a != b)
        problems.append(f"{art.name}: the code at {own} differs from the compiled code from byte {first}")
    return problems


def compiled_hash(art: Artifact) -> str:
    """The code with every link and immutable zeroed: the same for the same source and settings on any chain."""
    code = bytearray(art.runtime)
    for ranges in [*art.links.values(), *art.immutables.values()]:
        for start, length in ranges:
            code[start : start + length] = bytes(length)
    return "0x" + keccak(bytes(code)).hex()


def linked_libraries(art: Artifact, onchain: bytes) -> dict[str, str]:
    """The library addresses written into ``onchain`` at the artifact's link positions."""
    out: dict[str, str] = {}
    for lib, ranges in art.links.items():
        seen = {"0x" + onchain[s : s + n].hex() for s, n in ranges}
        if len(seen) != 1:
            raise ArtifactError(f"{art.name} links {lib} to more than one address: {sorted(seen)}")
        out[lib] = seen.pop()
    return out


def abi_type(item: dict[str, Any]) -> str:
    """An ABI input as the type string ``eth_abi`` reads, tuples written out."""
    t = str(item["type"])
    if t.startswith("tuple"):
        inner = ",".join(abi_type(c) for c in item["components"])
        return f"({inner}){t[len('tuple') :]}"
    return t


def linked_creation(art: Artifact, libraries: dict[str, str]) -> tuple[list[str], bytes]:
    """The creation code with its library links filled, or why it cannot be."""
    code = bytearray(art.creation)
    for lib, ranges in (art.creation_links or {}).items():
        if lib not in libraries:
            return [f"{art.name}'s creation code links {lib}, which the deploy did not record"], b""
        for start, length in ranges:
            code[start : start + length] = _addr(libraries[lib])[-length:]
    return [], bytes(code)


def creation_args(art: Artifact, tx_input: bytes, libraries: dict[str, str]) -> tuple[list[str], bytes]:
    """Whether a deploy transaction's input is this artifact's creation code with these libraries linked; the problems
    and the constructor arguments that follow the code. The constructor is compiled code, so with the code and the
    arguments pinned every immutable it writes is pinned too."""
    found, code = linked_creation(art, libraries)
    if found:
        return found, b""
    if tx_input[: len(code)] != code:
        return [f"{art.name}: the deploy transaction did not carry the compiled creation code"], b""
    return [], tx_input[len(code) :]


def create2_address(deployer: str, salt: bytes, init_code: bytes) -> str:
    """The address CREATE2 gives ``init_code`` with ``salt`` from ``deployer``."""
    digest = keccak(bytes([0xFF]) + _addr(deployer) + salt + keccak(init_code))
    return "0x" + digest[-20:].hex()
