"""The other DEXs on HSK Chain (PRD W4): the constant-product venues beside HSKSwap, read pinned to one block.

Two venues on mainnet, each verified from its explorer-verified source (``research/hsk/HSK_FACTS.md``, AR1):

- **HyperIndex**, a Uniswap V2 fork. ``HyperindexV2Factory`` charges a fixed 0.30%: its pair's K check is
  ``balance·1000 - amountIn·3``, so the output is ``in·997·rOut / (rIn·1000 + in·997)``, Uniswap V2's formula.
- **WoofSwap**, a Solidly-style AMM. Its ``PairFactory`` sets the fee (``getFee(stable)``, 20 = 0.20% at the probe, at
  most 50) and may change it, so it is read with the reserves; a volatile pair's output is
  ``a·rOut / (rIn + a)`` with ``a = in - in·fee/10000`` (``Pair.getAmountOut``). A paused factory refuses every swap.

Testnet has neither venue: no code at HyperIndex's factory there, and WoofSwap's pairs are mainnet contracts.

Every number here is an integer in the tokens' own units; nothing is rounded before a caller decides to.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from daruma_core.chain.reader import Block, ChainError, Reverted, Rpc, call_view

ZERO = "0x0000000000000000000000000000000000000000"
Kind = Literal["univ2", "solidly"]


@dataclass(frozen=True)
class Venue:
    name: str
    kind: Kind
    factory: str
    fee_bps: int | None
    """Fixed by the venue's code (HyperIndex: 30), or None when the factory sets it and it is read each time."""


VENUES: dict[int, tuple[Venue, ...]] = {
    177: (
        Venue("HyperIndex", "univ2", "0x09ee9ecc6e2b458508e05da7f90e324ae54620d2", 30),
        Venue("WoofSwap", "solidly", "0x40d7C438Cc61D97597284994379166Ad571c27c4", None),
    ),
    133: (),
}
"""The venues of each chain, from their factories' verified sources (AR1, 2026-11-29)."""


@dataclass(frozen=True)
class Pair:
    venue: Venue
    pair: str
    token0: str
    token1: str
    reserve0: int
    reserve1: int
    fee_bps: int
    paused: bool
    block: Block

    def reserves_for(self, token_in: str) -> tuple[int, int]:
        """(reserve of the token going in, reserve of the token coming out)."""
        if token_in.lower() == self.token0.lower():
            return self.reserve0, self.reserve1
        if token_in.lower() == self.token1.lower():
            return self.reserve1, self.reserve0
        raise ValueError(f"{token_in} is not in pair {self.pair}")

    def amount_out(self, amount_in: int, token_in: str) -> int:
        """What a swap of ``amount_in`` of ``token_in`` receives, by this venue's own integer math. Zero when paused."""
        if self.paused or amount_in <= 0:
            return 0
        r_in, r_out = self.reserves_for(token_in)
        return amount_out(self.venue.kind, amount_in, r_in, r_out, self.fee_bps)


def amount_out(kind: Kind, amount_in: int, r_in: int, r_out: int, fee_bps: int) -> int:
    """The output of a constant-product swap, exactly as each venue's contract computes it."""
    if amount_in <= 0 or r_in <= 0 or r_out <= 0:
        return 0
    if kind == "univ2":
        # UniswapV2Library.getAmountOut with the fee as the pair's K check has it: 1000 - 3 for 0.30%
        with_fee = amount_in * (10_000 - fee_bps)
        return with_fee * r_out // (r_in * 10_000 + with_fee)
    # Solidly Pair.getAmountOut, volatile: the fee is taken from the input first, then x·y = k
    a = amount_in - amount_in * fee_bps // 10_000
    return a * r_out // (r_in + a)


def find_pair(rpc: Rpc, venue: Venue, token_a: str, token_b: str, block: Block) -> str | None:
    """The venue's pair for two tokens, from its factory; None when it has none (a Solidly venue's volatile pair)."""
    if venue.kind == "univ2":
        (pair,) = call_view(
            rpc, venue.factory, "getPair", ("address", "address"), ("address",), (token_a, token_b), block
        )
    else:
        (pair,) = call_view(rpc, venue.factory, "getPair", ("address", "address", "bool"), ("address",),
                            (token_a, token_b, False), block)  # fmt: skip
    return None if str(pair).lower() == ZERO else str(pair)


def read_pair(rpc: Rpc, venue: Venue, pair: str, block: Block) -> Pair:
    """A pair's token order, reserves, fee and paused state, all at ``block``."""
    (t0,) = call_view(rpc, pair, "token0", (), ("address",), (), block)
    (t1,) = call_view(rpc, pair, "token1", (), ("address",), (), block)
    r = call_view(rpc, pair, "getReserves", (), ("uint256", "uint256", "uint256"), (), block)
    if venue.kind == "univ2":
        fee = venue.fee_bps if venue.fee_bps is not None else 30
        paused = False
    else:
        (stable,) = call_view(rpc, pair, "stable", (), ("bool",), (), block)
        if stable:
            raise ChainError(f"{pair} is a stable pair: only volatile (x·y = k) pairs are read")
        (fee_raw,) = call_view(rpc, venue.factory, "getFee", ("bool",), ("uint256",), (False,), block)
        (paused,) = call_view(rpc, venue.factory, "isPaused", (), ("bool",), (), block)
        fee = int(fee_raw)
    return Pair(venue, pair, str(t0), str(t1), int(r[0]), int(r[1]), int(fee), bool(paused), block)


def pairs_for(rpc: Rpc, chain_id: int, asset: str, quote: str, block: Block) -> list[Pair | tuple[Venue, str]]:
    """Every venue's pair for ``asset``/``quote``: the pair read, or the venue with why it could not be."""
    out: list[Pair | tuple[Venue, str]] = []
    for venue in VENUES.get(chain_id, ()):
        try:
            pair = find_pair(rpc, venue, asset, quote, block)
            if pair is None:
                out.append((venue, "no pair for this asset"))
                continue
            out.append(read_pair(rpc, venue, pair, block))
        except (ChainError, Reverted) as error:
            out.append((venue, f"{type(error).__name__}: {error}"))
    return out
