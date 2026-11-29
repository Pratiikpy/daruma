"""The keeper's duties, as pure functions of what the chain says now: each returns the calls to make and the alerts to
raise, with a reason for every one.

The keeper is a third key, separate from the agent's and the owner's. It writes the world reference into the feed, it
settles decisions at their horizons, it rolls the vault's day, and when a position's exit rule has fired and the agent
has not acted, it closes the position itself (PRD V11, P5'). Every call it makes is one the contracts let anyone or
the keeper alone make, inside the contracts' own bounds; nothing it does can move funds anywhere but back into the
vault.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from daruma_core.chain.pricing import StopReason, exit_floor

HOUR = 3_600
DAY = 86_400
SETTLE_WINDOW = 600
"""``DecisionBook.SETTLE_WINDOW``: a decision settled later than this after its horizon is scored as late."""
MAX_HORIZON = 7 * DAY
REVEAL_GRACE = DAY
MIN_MOVE_TICKS = 3
"""The reference is rewritten when the world moves at least this far, or before it would go stale."""
STOP_GRACE_S = 120
"""How long the agent has to take a fired exit itself before the keeper takes it."""
SETTLE_PER_PASS = 8


@dataclass(frozen=True)
class Action:
    terms: dict[str, Any]
    reason: str


@dataclass(frozen=True)
class Alert:
    kind: str
    reason: str
    at: int
    subject: str = ""
    """What the alert is about (a pool, an asset), so two pools' alerts are never taken for one."""


@dataclass(frozen=True)
class FeedState:
    """``ReferenceFeed.configOf`` and ``refOf`` for one pool."""

    enabled: bool
    max_step_ticks: int
    max_hour_ticks: int
    min_interval: int
    max_age: int
    tick: int
    updated_at: int
    budget: int


@dataclass(frozen=True)
class Target:
    """The world tick the reference should follow (B11), or None with why."""

    tick: int | None
    state: str
    why: str


def reference_duty(
    pool: str, feed: FeedState, target: Target, now: int, settle_due: bool = False, trade_due: bool = False
) -> tuple[list[Action], list[Alert]]:
    """One step toward the world tick, inside the feed's step, hourly budget and interval; never a write on a down
    reference, which lets the feed go stale so the vault stops buying while every exit stays open (PRD P14).

    A write that moves nothing restarts the feed's refill clock (``ReferenceFeed.update`` sets ``updatedAt``), so it
    is sent only when the feed is ageing, or when a settlement is due this pass: ``DecisionBook.settle`` counts the
    reference fresh only if it was written within ``SETTLE_WINDOW`` of the horizon, so a calm market must not leave a
    decision scored on a stale world."""
    alerts: list[Alert] = []
    if not feed.enabled:
        return [], [Alert("reference", f"the feed is not configured for {pool}", now, pool)]
    stale_at = feed.updated_at + feed.max_age
    if target.tick is None:
        why = (
            f"{pool}: the reference is {target.state}: {target.why}; the feed goes stale at {stale_at} and buying stops"
        )
        alerts.append(Alert("reference", why, now, pool))
        return [], alerts
    if target.state not in {"ok", "testnet"}:
        alerts.append(Alert("reference", f"{pool}: the reference is {target.state}: {target.why}", now, pool))
    if now < feed.updated_at + feed.min_interval:
        return [], alerts
    budget = min(feed.max_hour_ticks, feed.budget + (now - feed.updated_at) * feed.max_hour_ticks // HOUR)
    allowed = min(feed.max_step_ticks, budget)
    delta = target.tick - feed.tick
    move = max(-allowed, min(allowed, delta))
    ageing = now - feed.updated_at >= feed.max_age // 2
    if move != delta:
        alerts.append(Alert("reference", f"{pool}: the world is {delta} ticks away; the feed allows {allowed} now", now,
                            pool))  # fmt: skip
    # a settlement or a trade about to read the reference needs it written now, moved or not: the kernel accepts a
    # world price only seconds old (``Policy.max_reference_age_s``)
    forced = settle_due or trade_due
    if move == 0 and not (ageing or forced):
        return [], alerts
    if abs(delta) < MIN_MOVE_TICKS and not (ageing or forced):
        return [], alerts
    if move:
        why = f"toward the world tick {target.tick} by {move}"
    else:
        why = ("written for a settlement due now" if settle_due else "written for a trade about to read it"
               if trade_due else "refreshed before it goes stale")  # fmt: skip
    return [Action({"kind": "refUpdate", "pool": pool, "tick": feed.tick + move}, why)], alerts


@dataclass(frozen=True)
class OpenDecision:
    """One decision from ``DecisionBook.decision``: committed or revealed, not yet settled."""

    id: int
    status: str
    """``committed`` or ``revealed``."""
    committed_at: int
    horizon: int
    pool: str = ""
    """The pool the decision's claim is about (its note's ``pool``)."""


def settlement_duty(
    open_decisions: list[OpenDecision], now: int, oldest_open: int | None = None
) -> tuple[list[Action], list[Alert]]:
    """Settle every revealed decision whose horizon has passed, and every unrevealed one past the reveal grace, oldest
    first, at most ``SETTLE_PER_PASS`` a pass; every overdue decision is an alert, actioned this pass or not, and the
    oldest unsettled decision is reported."""
    actions: list[Action] = []
    alerts: list[Alert] = []
    overdue = 0
    for d in sorted(open_decisions, key=lambda x: x.id):
        if d.status == "revealed":
            end = d.committed_at + d.horizon
            if now >= end and len(actions) < SETTLE_PER_PASS:
                actions.append(Action({"kind": "settle", "id": d.id}, f"its horizon passed at {end}"))
            if now > end + SETTLE_WINDOW:
                overdue += 1
        elif d.status == "committed":
            until = d.committed_at + MAX_HORIZON + REVEAL_GRACE
            if now > until and len(actions) < SETTLE_PER_PASS:
                actions.append(Action({"kind": "settleUnrevealed", "id": d.id}, f"never revealed by {until}"))
            if now > until + SETTLE_WINDOW:
                overdue += 1
    if overdue:
        alerts.append(Alert("settlement", f"{overdue} decision(s) past their settlement window; the oldest open is "
                                          f"{oldest_open}", now))  # fmt: skip
    return actions, alerts


def day_duty(vault_day: int, now: int) -> list[Action]:
    """Roll the vault's day when it has not rolled yet, so its views (``checkTrade``) see today."""
    if vault_day < now // DAY:
        return [Action({"kind": "checkpoint"}, f"the vault is still on day {vault_day}, today is {now // DAY}")]
    return []


@dataclass(frozen=True)
class Balance:
    """One token's balance in the vault against the vault's own book of it."""

    token: str
    actual: int
    booked: int


def reconcile_duty(balances: list[Balance], now: int) -> tuple[list[Action], list[Alert]]:
    """PRD P10, every block: a token the vault holds less of than its book says is reconciled at once, which pauses
    entries on chain (``VaultLedger.reconcile``); a surplus, tokens someone sent in, is reconciled into the book and
    reported. A surplus does not pause: the vault's security review proved that pausing on an inbound transfer let a
    1-wei donation stop all buying (BUILD-STATUS section 4)."""
    actions: list[Action] = []
    alerts: list[Alert] = []
    for b in balances:
        if b.actual == b.booked:
            continue
        actions.append(Action({"kind": "reconcile", "token": b.token},
                              f"{b.token}: balance {b.actual}, book {b.booked}"))  # fmt: skip
        if b.actual < b.booked:
            why = f"{b.booked - b.actual} of {b.token} left the vault outside its book: entries pause on chain now"
        else:
            why = f"{b.actual - b.booked} of {b.token} was sent into the vault: it is booked as the owner's"
        alerts.append(Alert("balance", why, now, b.token))
    return actions, alerts


@dataclass(frozen=True)
class KeeperState:
    """What the keeper remembers between passes: when it first saw each fired exit."""

    fired_since: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class Position:
    asset: str
    qty: int
    stop: StopReason
    refused: str = ""
    """Why the vault would refuse ``stopOut`` from anyone but the owner now (``VaultLedger.stopOut``: a stale world
    price, the TWAP off the world, spot off the TWAP), or empty when it would accept it."""


def stop_duty(positions: list[Position], state: KeeperState, now: int) -> tuple[list[Action], list[Alert], KeeperState]:
    """Take a fired exit the agent has not taken: at once for a silent agent or a halt, after a grace otherwise. An exit
    the vault would refuse from the keeper is not sent; it is an alert naming why and that only the owner can exit."""
    actions: list[Action] = []
    alerts: list[Alert] = []
    seen: dict[str, int] = {}
    for p in positions:
        if p.qty == 0 or p.stop is StopReason.NONE:
            continue
        first = state.fired_since.get(p.asset, now)
        seen[p.asset] = first
        urgent = p.stop in {StopReason.DEAD_MAN, StopReason.HALT}
        if not (urgent or now - first >= STOP_GRACE_S):
            continue
        if p.refused:
            why = (
                f"{p.stop.name.lower()} fired on {p.asset} but the vault refuses a third address now: {p.refused}; "
                "only the owner can exit"
            )
            alerts.append(Alert("stop", why, now, p.asset))
            continue
        who = "the agent is silent" if p.stop is StopReason.DEAD_MAN else f"the agent left it {now - first} s"
        actions.append(Action({"kind": "stopOut", "asset": p.asset, "maxSliceIn": p.qty},
                              f"{p.stop.name.lower()} fired; {who}"))  # fmt: skip
    return actions, alerts, KeeperState(seen)


def watch(*, agent_heartbeat: int, heartbeat_timeout: int, spot_tick: int, ref_tick: int, ref_fresh: bool,
          max_ref_dev: int, keeper_last_pass: int, pass_every_s: int, now: int,
          pool: str = "") -> list[Alert]:  # fmt: skip
    """The alerts a stranger watching the vault would want: a silent agent, a silent keeper, a pool away from the
    world."""
    out: list[Alert] = []
    if heartbeat_timeout and agent_heartbeat == 0:
        out.append(Alert("agent", "the agent has never sent a heartbeat", now))
    if heartbeat_timeout and agent_heartbeat and now - agent_heartbeat > heartbeat_timeout // 2:
        out.append(Alert("agent", f"no heartbeat for {now - agent_heartbeat} s of {heartbeat_timeout}", now))
    if keeper_last_pass and now - keeper_last_pass > 3 * pass_every_s:
        out.append(Alert("keeper", f"the keeper last ran {now - keeper_last_pass} s ago", now))
    if ref_fresh and abs(spot_tick - ref_tick) > max_ref_dev:
        out.append(Alert("price", f"the pool {pool} is {spot_tick - ref_tick} ticks from the world, band {max_ref_dev}",
                         now, pool))  # fmt: skip
    if not ref_fresh:
        out.append(Alert("price", f"the world reference for {pool} on chain is stale: buying is stopped", now, pool))
    return out


def owner_exit_min_out(*, asset_is_token0: bool, fee: int, ref_tick: int, qty: int, exit_slip_bps: int) -> int:
    """The floor for the owner's own ``ownerExit``, valued at the world reference less the fee and the exit band: what
    the app proposes, so the owner never sells into a pool pushed away from the world."""
    return exit_floor(asset_is_token0, fee, ref_tick, qty, exit_slip_bps)
