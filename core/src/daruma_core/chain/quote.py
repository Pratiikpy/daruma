"""HSKSwap's QuoterV2 for one exact input, at one block: the amount out, the price impact and the gas it reports.

The quoter simulates the swap through the pool itself, which is the pre-commit simulation the kernel's gate 5 reads
(``SimulationStage.QUOTE``). The gateway quotes the same way (``gateway/src/quote/direct.ts``) and its live tests show
the quoter agrees with a direct ``eth_call``; the addresses are the gateway's network table
(``gateway/src/config/networks.ts``).
"""

from __future__ import annotations

from dataclasses import dataclass

from eth_abi.abi import decode, encode

from daruma_core.chain.pricing import BPS
from daruma_core.chain.reader import Block, Reverted, Rpc, block_param, selector

QUOTER_V2 = {177: "0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD", 133: "0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC"}
_ARGS = ("(address,address,uint256,uint24,uint160)",)


@dataclass(frozen=True)
class Quote:
    ok: bool
    revert: str | None
    amount_out: int
    impact_bps: int
    sqrt_price_after: int
    gas_estimate: int


def quote_exact_input(
    rpc: Rpc, chain_id: int, token_in: str, token_out: str, fee: int, amount_in: int, spot_sqrt: int, block: Block
) -> Quote:
    """``quoteExactInputSingle`` as an ``eth_call``; impact is the move of the price, in basis points of it."""
    data = selector("quoteExactInputSingle", _ARGS) + encode(list(_ARGS), [(token_in, token_out, amount_in, fee, 0)])
    try:
        result = rpc.request("eth_call", [{"to": QUOTER_V2[chain_id], "data": "0x" + data.hex()}, block_param(block)])
    except Reverted as r:
        return Quote(False, r.data, 0, 0, 0, 0)
    out, sqrt_after, _, gas = decode(["uint256", "uint160", "uint32", "uint256"], bytes.fromhex(str(result)[2:]))
    before = spot_sqrt * spot_sqrt
    after = sqrt_after * sqrt_after
    impact = (abs(after - before) * BPS + before - 1) // before
    return Quote(True, None, out, impact, sqrt_after, gas)
