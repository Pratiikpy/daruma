"""Everything the kernel rules on, read at one block: the vault, the pool and its world reference from the chain, a
quote from HSKSwap's QuoterV2, the vault's own ``checkTrade`` once a decision exists, the token safety certificate from
the gateway, and the risk state from the vault's figures and the record.

Every read is pinned to one block by its hash (EIP-1898), so the facts are one instant even across a reorg. What no
source supplies yet is named where it is set: the planner's leash baseline and the claim's payoff are the proposer's,
recorded with the proposal. Protections come from the vault's closed trades on chain and its loss ladder
(``protect/protections.py``).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal

from daruma_core.chain.pricing import value_at_tick
from daruma_core.chain.quote import quote_exact_input
from daruma_core.chain.reader import Rpc, call_view, read_pool, read_vault, simulate
from daruma_core.chain.vault import Trade
from daruma_core.costs import decision_gas_units
from daruma_core.kernel.types import Facts, Leash, Policy, Proposal, QuoteFacts, Simulation, SimulationStage
from daruma_core.ledger.chain import Ledger
from daruma_core.protect.protections import current_locks
from daruma_core.risk.calibration import Prediction
from daruma_core.risk.circuit import BookState, assess

WHSK = {177: "0xb210d2120d57b758ee163cffb43e73728c471cf1", 133: "0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6"}
"""Wrapped HSK per chain (the gateway's network table, `gateway/src/config/networks.ts`): gas is paid in HSK."""


def hsk_pool(trading_pool: str, trading_asset: str, chain_id: int, pool_of_asset: Callable[[str], str]) -> str:
    """The pool whose price values gas: the trading pool when it is WHSK's, else the vault's listed WHSK pool. Gas
    valued at another asset's price (WETH, WBTC) would be off by that asset's price against HSK, so with no WHSK pool
    listed the cost cannot be known and the decision is refused."""
    whsk = WHSK.get(chain_id)
    if whsk is None:
        raise ValueError(f"no wrapped HSK known for chain {chain_id}: gas cannot be valued")
    if trading_asset.lower() == whsk:
        return trading_pool
    listed = pool_of_asset(whsk)
    if int(listed, 16) == 0:
        raise ValueError("the vault lists no WHSK pool, so gas, paid in HSK, cannot be valued in the quote token")
    return listed


@dataclass(frozen=True)
class Proposer:
    """What the proposer of a trade states beside it: the asset weight its rules hold, how far a model view may tilt
    it, and the claim's gain over its loss."""

    baseline_asset_bps: int
    tilt_bps: int
    payoff: Decimal


def predictions(ledger: Ledger) -> tuple[Prediction, ...]:
    """Every settled decision in the record with the odds it stated: what calibration-gated sizing reads."""
    stated: dict[int, int] = {}
    out: list[Prediction] = []
    for seq in range(ledger.count()):
        e = ledger.entry(seq)
        if e.kind == "decision":
            stated[int(e.body["decisionId"])] = int(e.body["note"]["probBps"])
        elif e.kind == "settlement":
            did = int(e.body["decisionId"])
            if did in stated:
                out.append(Prediction(stated[did] / 10_000, bool(e.body["outcome"]["poolOutcome"])))
    return tuple(out)


def consecutive_rejections(ledger: Ledger) -> int:
    """The rulings at the end of the record that refused, in a row."""
    n = 0
    for seq in range(ledger.count() - 1, -1, -1):
        e = ledger.entry(seq)
        if e.kind != "ruling":
            continue
        if not e.body.get("refused"):
            break
        n += 1
    return n


def build(
    rpc: Rpc,
    *,
    vault: str,
    pool: str,
    chain_id: int,
    proposal: Proposal,
    stage: SimulationStage,
    certified: bool,
    engine_halted: str | None,
    ledger: Ledger,
    proposer: Proposer,
    agent: str,
    trade: Trade | None = None,
    policy: Policy | None = None,
) -> Facts:
    head = rpc.request("eth_getBlockByNumber", ["latest", False])
    at: str = head["hash"]
    number, now = int(head["number"], 16), int(head["timestamp"], 16)
    vf, cfg, _book, reference = read_vault(rpc, vault, pool, chain_id, at)
    pf = read_pool(rpc, vault, cfg, reference, vf.mandate.twap_window, now, certified=certified, block=at)
    token_in, token_out = (vf.quote_token, cfg.asset) if proposal.buy else (cfg.asset, vf.quote_token)
    q = quote_exact_input(rpc, chain_id, token_in, token_out, cfg.fee, proposal.amount_in, pf.spot_sqrt, at)
    gas_price = int(rpc.request("eth_gasPrice", []), 16)
    # the whole decision, as measured: commit, reveal, the vault's swap and the settlement (daruma_core.costs)
    gas_wei = decision_gas_units(q.gas_estimate) * gas_price
    # gas is paid in HSK, so it is valued at the WHSK pool's TWAP, whichever pool trades; with no TWAP it is not valued
    # (None, which gate 12 refuses a buy for) and never taken at the pool's spot price, which one swap can move
    gas_pool = hsk_pool(
        pool,
        cfg.asset,
        chain_id,
        lambda a: str(call_view(rpc, vault, "poolOfAsset", ("address",), ("address",), (a,), at)[0]),
    )
    if gas_pool.lower() == pool.lower():
        gas_quote = None if pf.twap_tick is None else value_at_tick(cfg.asset_is_token0, pf.twap_tick, gas_wei)
    else:
        _gvf, gcfg, _gbook, gref = read_vault(rpc, vault, gas_pool, chain_id, at)
        gpf = read_pool(rpc, vault, gcfg, gref, vf.mandate.twap_window, now, certified=certified, block=at)
        gas_quote = None if gpf.twap_tick is None else value_at_tick(gcfg.asset_is_token0, gpf.twap_tick, gas_wei)
    if stage is SimulationStage.VAULT:
        if trade is None:
            raise ValueError("the vault's own check needs the trade it would run")
        sim = simulate(rpc, vault, agent, trade, at)
    else:
        sim = Simulation(q.ok, q.revert, 0, SimulationStage.QUOTE)
    one = Decimal(max(vf.hwm_nav, 1))
    state = BookState(equity=Decimal(vf.nav) / one, peak_equity=Decimal(max(vf.hwm_nav, vf.nav)) / one,
                      session_open_equity=Decimal(max(vf.day_start_nav, 1)) / one)  # fmt: skip
    breaker, _trips = assess(state)
    return Facts(
        block_number=number,
        block_hash=at,
        now=now,
        snapshot_age_s=0,
        vault=vf,
        pool=pf,
        quote=QuoteFacts(q.amount_out, q.impact_bps, q.sqrt_price_after, 0, q.gas_estimate, gas_price, gas_quote),
        simulation=sim,
        breaker=breaker,
        drawdown=state.total_drawdown,
        engine_halted=engine_halted,
        protections=tuple(
            current_locks(
                rpc,
                vault,
                vf.quote_token,
                [cfg.asset],
                number,
                now,
                ladder_step=vf.ladder_step,
                ladder_until=vf.ladder_until,
                starting_balance=vf.hwm_nav,
            )
        ),
        consecutive_rejections=consecutive_rejections(ledger),
        leash=Leash(baseline_asset_bps=proposer.baseline_asset_bps, tilt_bps=proposer.tilt_bps, downtrend=False),
        predictions=predictions(ledger),
        payoff=proposer.payoff,
        owner_approved=None,
        policy=policy or Policy(),
    )
