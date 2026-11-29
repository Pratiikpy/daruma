"""Protections: rules that, after closed trades, stop new entries for a while, each with a reason and an end, lifting by
themselves (PRD P6).

Ported from freqtrade (``freqtrade/plugins/protections``, ``protectionmanager.py``, ``data/metrics.py``): the same four
rules, the same parameter names and defaults, the same reason texts and the same lock end (the latest close among the
trades that caused it, plus the stop duration, or the next ``unlock_at``). They read Daruma's closed trades
(``trades.py``), rebuilt from the chain. Changes from the source, each for a reason:

- durations are in minutes only: Daruma has no candles, so the ``*_candles`` variants have nothing to count;
- every parameter is checked when the protections are built (the source leaves "TODO: Implement checks to limit
  max_drawdown to sensible values"): a drawdown limit must be a ratio in ``(0, 1]``, counts and durations positive,
  ``stop_duration`` and ``unlock_at`` not both;
- the vault's own loss ladder (``riskState`` step and until) is a protection too, read from the chain, so the risk
  panel shows the on-chain brake beside the off-chain ones;
- the cooldown's lock reason no longer doubles "for" (freqtrade's reads "Cooldown period for for 60 minutes");
- a spot vault cannot be liquidated or short, so StoplossGuard counts the stop-loss and trailing stops, and the
  ``only_per_side`` option has one side.

A protection never stops an exit: the kernel applies them to buys only (PRD P19).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from daruma_core.kernel.types import Protection
from daruma_core.protect.trades import STOP_REASONS, ClosedTrade


def _plural(n: int, one: str, many: str) -> str:
    return one if n == 1 else many


class ProtectionConfigError(ValueError):
    pass


@dataclass(frozen=True)
class Lock:
    name: str
    reason: str
    until: int
    asset: str | None
    """None: every asset (freqtrade's global stop)."""

    def protection(self) -> Protection:
        return Protection(self.name, self.reason, self.until, self.asset)


class _Base:
    name = "Protection"
    has_global_stop = False
    has_local_stop = False

    def __init__(self, cfg: dict[str, Any]) -> None:
        if "stop_duration_candles" in cfg or "lookback_period_candles" in cfg:
            raise ProtectionConfigError(
                f"{self.name}: Daruma has no candles; give stop_duration and lookback_period in minutes"
            )
        if "stop_duration" in cfg and "unlock_at" in cfg:
            raise ProtectionConfigError(f"{self.name}: give stop_duration or unlock_at, not both")
        self._unlock_at: str | None = cfg.get("unlock_at")
        if self._unlock_at is not None:
            hh, _, mm = self._unlock_at.partition(":")
            if not (hh.isdigit() and mm.isdigit() and 0 <= int(hh) < 24 and 0 <= int(mm) < 60):
                raise ProtectionConfigError(f"{self.name}: unlock_at {self._unlock_at!r} is not HH:MM")
        self._stop_duration = int(cfg.get("stop_duration", 60))
        self._lookback_period = int(cfg.get("lookback_period", 60))
        if self._stop_duration <= 0 or self._lookback_period <= 0:
            raise ProtectionConfigError(f"{self.name}: stop_duration and lookback_period must be positive minutes")

    @property
    def stop_duration_str(self) -> str:
        return f"{self._stop_duration} {_plural(self._stop_duration, 'minute', 'minutes')}"

    @property
    def lookback_period_str(self) -> str:
        return f"{self._lookback_period} {_plural(self._lookback_period, 'minute', 'minutes')}"

    @property
    def unlock_reason_time_element(self) -> str:
        return f"until {self._unlock_at}" if self._unlock_at is not None else f"for {self.stop_duration_str}"

    def calculate_lock_end(self, trades: Sequence[ClosedTrade]) -> int:
        """freqtrade's ``calculate_lock_end``: the latest close plus the duration, or the next ``unlock_at`` (UTC)."""
        latest = max(t.closed_at for t in trades)
        if self._unlock_at is not None:
            when = datetime.fromtimestamp(latest, UTC)
            hh, mm = (int(x) for x in self._unlock_at.split(":"))
            unlock = when.replace(hour=hh, minute=mm, second=0, microsecond=0)
            if unlock < when:
                unlock += timedelta(days=1)
            return int(unlock.timestamp())
        return latest + self._stop_duration * 60

    def _window(self, trades: Sequence[ClosedTrade], now: int, asset: str | None) -> list[ClosedTrade]:
        start = now - self._lookback_period * 60
        return [t for t in trades if t.closed_at > start and (asset is None or t.asset == asset)]

    def global_stop(self, trades: Sequence[ClosedTrade], now: int, starting_balance: int) -> Lock | None:
        return None

    def stop_per_pair(self, trades: Sequence[ClosedTrade], asset: str, now: int, starting_balance: int) -> Lock | None:
        return None


class CooldownPeriod(_Base):
    name = "CooldownPeriod"
    has_local_stop = True

    def _reason(self) -> str:
        # freqtrade writes "Cooldown period for {element}", which reads "for for 60 minutes"; its tests check only the
        # short description, so the doubled word ships in every lock reason. Fixed here.
        return f"Cooldown period {self.unlock_reason_time_element}."

    def stop_per_pair(self, trades: Sequence[ClosedTrade], asset: str, now: int, starting_balance: int) -> Lock | None:
        recent = self._window(trades, now, asset)
        if not recent:
            return None
        last = max(recent, key=lambda t: t.closed_at)
        return Lock(self.name, self._reason(), self.calculate_lock_end([last]), asset)


class StoplossGuard(_Base):
    name = "StoplossGuard"
    has_global_stop = True
    has_local_stop = True

    def __init__(self, cfg: dict[str, Any]) -> None:
        super().__init__(cfg)
        self._trade_limit = int(cfg.get("trade_limit", 10))
        self._disable_global_stop = bool(cfg.get("only_per_pair", False))
        self._profit_limit = float(cfg.get("required_profit", 0.0))
        if self._trade_limit < 1:
            raise ProtectionConfigError(f"{self.name}: trade_limit must be at least 1")

    def _reason(self) -> str:
        return (
            f"{self._trade_limit} stoplosses in {self._lookback_period} min, locking {self.unlock_reason_time_element}."
        )

    def _guard(self, trades: Sequence[ClosedTrade], now: int, asset: str | None) -> Lock | None:
        hits = [t for t in self._window(trades, now, asset) if t.exit_reason in STOP_REASONS
                and t.profit_ratio and t.profit_ratio < self._profit_limit]  # fmt: skip
        if len(hits) < self._trade_limit:
            return None
        return Lock(self.name, self._reason(), self.calculate_lock_end(hits), asset)

    def global_stop(self, trades: Sequence[ClosedTrade], now: int, starting_balance: int) -> Lock | None:
        return None if self._disable_global_stop else self._guard(trades, now, None)

    def stop_per_pair(self, trades: Sequence[ClosedTrade], asset: str, now: int, starting_balance: int) -> Lock | None:
        return self._guard(trades, now, asset)


def max_drawdown(values: Sequence[float], starting_balance: float = 0.0, relative: bool = False) -> float:
    """freqtrade's ``calculate_max_drawdown`` on values in close order: the largest fall of their running sum below its
    running high (floored at zero, with a zero row first), absolute or, with a starting balance, relative."""
    if not values:
        raise ValueError("no trades")
    cum, high, worst_abs, worst_rel = 0.0, 0.0, 0.0, 0.0
    for v in values:
        cum += v
        high = max(high, cum, 0.0)
        worst_abs = min(worst_abs, cum - high)
        if starting_balance:
            peak = starting_balance + high
            worst_rel = max(worst_rel, (peak - (starting_balance + cum)) / peak)
    return worst_rel if relative else abs(worst_abs)


class MaxDrawdown(_Base):
    name = "MaxDrawdown"
    has_global_stop = True

    def __init__(self, cfg: dict[str, Any]) -> None:
        super().__init__(cfg)
        self._trade_limit = int(cfg.get("trade_limit", 1))
        self._max_allowed_drawdown = float(cfg.get("max_allowed_drawdown", 0.0))
        self._calculation_mode = str(cfg.get("calculation_mode", "ratios"))
        if self._trade_limit < 1:
            raise ProtectionConfigError(f"{self.name}: trade_limit must be at least 1")
        if not 0.0 < self._max_allowed_drawdown <= 1.0:
            raise ProtectionConfigError(f"{self.name}: max_allowed_drawdown must be a ratio above 0 and at most 1")
        if self._calculation_mode not in ("ratios", "equity"):
            raise ProtectionConfigError(f"{self.name}: calculation_mode is ratios or equity")

    def _reason(self, drawdown: float) -> str:
        return (f"{drawdown} passed {self._max_allowed_drawdown} in {self.lookback_period_str}, "
                f"locking {self.unlock_reason_time_element}.")  # fmt: skip

    def global_stop(self, trades: Sequence[ClosedTrade], now: int, starting_balance: int) -> Lock | None:
        window = sorted(self._window(trades, now, None), key=lambda t: t.closed_at)
        if len(window) < self._trade_limit:
            return None
        if self._calculation_mode == "equity":
            start = now - self._lookback_period * 60
            before = sum(t.profit_abs for t in trades if t.closed_at <= start)
            drawdown = max_drawdown(
                [float(t.profit_abs) for t in window], float(starting_balance + before), relative=True
            )
        else:
            drawdown = max_drawdown([t.profit_ratio for t in window])
        if drawdown > self._max_allowed_drawdown:
            return Lock(self.name, self._reason(drawdown), self.calculate_lock_end(window), None)
        return None


class LowProfitPairs(_Base):
    name = "LowProfitPairs"
    has_local_stop = True

    def __init__(self, cfg: dict[str, Any]) -> None:
        super().__init__(cfg)
        self._trade_limit = int(cfg.get("trade_limit", 1))
        self._required_profit = float(cfg.get("required_profit", 0.0))
        if self._trade_limit < 1:
            raise ProtectionConfigError(f"{self.name}: trade_limit must be at least 1")

    def _reason(self, profit: float) -> str:
        window = self.lookback_period_str
        return f"{profit} < {self._required_profit} in {window}, locking {self.unlock_reason_time_element}."

    def stop_per_pair(self, trades: Sequence[ClosedTrade], asset: str, now: int, starting_balance: int) -> Lock | None:
        window = self._window(trades, now, asset)
        if len(window) < self._trade_limit:
            return None
        profit = sum(t.profit_ratio for t in window)
        if profit < self._required_profit:
            return Lock(self.name, self._reason(profit), self.calculate_lock_end(window), asset)
        return None


RULES: dict[str, type[_Base]] = {c.name: c for c in (CooldownPeriod, StoplossGuard, MaxDrawdown, LowProfitPairs)}


def build(configs: Sequence[dict[str, Any]]) -> list[_Base]:
    """freqtrade's ``ProtectionManager`` construction: each entry names its ``method``."""
    out: list[_Base] = []
    for cfg in configs:
        method = cfg.get("method")
        if method not in RULES:
            raise ProtectionConfigError(f"no protection named {method!r}; known: {', '.join(sorted(RULES))}")
        out.append(RULES[str(method)]({k: v for k, v in cfg.items() if k != "method"}))
    return out


def active(rules: Sequence[_Base], trades: Sequence[ClosedTrade], assets: Sequence[str], now: int,
           starting_balance: int) -> list[Lock]:  # fmt: skip
    """Every lock in force now: global stops, then each asset's; a lock whose end has passed is gone by itself."""
    locks: list[Lock] = []
    for r in rules:
        if r.has_global_stop and (g := r.global_stop(trades, now, starting_balance)) is not None:
            locks.append(g)
        if r.has_local_stop:
            locks += [x for a in assets if (x := r.stop_per_pair(trades, a, now, starting_balance)) is not None]
    return [x for x in locks if x.until > now]


def ladder_lock(step: int, until: int, now: int) -> Lock | None:
    """The vault's own loss ladder, as the risk panel shows it: in force while ``until`` is ahead."""
    if step == 0 or until <= now:
        return None
    return Lock("LossLadder", f"the vault's loss ladder is at step {step}: buying is limited on chain", until, None)


DEFAULT_PROTECTIONS: tuple[dict[str, Any], ...] = (
    # a close on an asset holds back buying it again for half an hour: on HSKSwap a round trip costs about 85 bps
    # (X1), so churning one asset is the costliest mistake a small vault can make
    {"method": "CooldownPeriod", "lookback_period": 30, "stop_duration": 30},
    # two stops in a day: no new entries anywhere for twelve hours
    {"method": "StoplossGuard", "lookback_period": 1440, "trade_limit": 2, "stop_duration": 720},
    # closes that add up to an 8% fall within a day (at least three of them): no new entries for twelve hours
    {"method": "MaxDrawdown", "lookback_period": 1440, "trade_limit": 3, "max_allowed_drawdown": 0.08,
     "stop_duration": 720},
    # an asset whose last three closes in two days lost more than 2% between them is left alone for a day
    {"method": "LowProfitPairs", "lookback_period": 2880, "trade_limit": 3, "required_profit": -0.02,
     "stop_duration": 1440},
)  # fmt: skip
"""Daruma's settings, chosen for a vault that trades about 20 USDT a few times a day (judgement call recorded in
BUILD-STATUS section 22)."""

BLOCK_SECONDS = 2
"""HSK Chain's block time (research/hsk/HSK_FACTS.md): how far back the trades are read for the longest lookback."""


def current_locks(rpc: Any, vault: str, quote: str, assets: Sequence[str], head: int, now: int, *, ladder_step: int,
                  ladder_until: int, starting_balance: int,
                  configs: Sequence[dict[str, Any]] = DEFAULT_PROTECTIONS) -> list[Protection]:  # fmt: skip
    """Every protection in force at the head: the rules over the closed trades in their longest lookback, then the
    vault's ladder."""
    from daruma_core.protect.trades import closed_trades

    rules = build(configs)
    longest = max(r._lookback_period for r in rules) * 60 if rules else 0
    start = max(0, head - longest // BLOCK_SECONDS - 30)
    trades = closed_trades(rpc, vault, quote, start, head)
    locks = active(rules, trades, [a.lower() for a in assets], now, starting_balance)
    ladder = ladder_lock(ladder_step, ladder_until, now)
    return [x.protection() for x in [*locks, *([ladder] if ladder else [])]]
