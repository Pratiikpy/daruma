"""PRD T4's rule model: when a rule holds (finalized block and head, executable and average price), and the floor
that makes the vault refuse a fill past the level."""

from __future__ import annotations

from decimal import Decimal

import pytest

from daruma_core.rules.model import Observation, Rule, floor, holds

NOW = 1_800_000_000


def rule(side: str = "buy", op: str = "below", level: str = "1650") -> Rule:
    return Rule("0xpool", side, op, level, 20 * 10**6, NOW + 86_400, "buy WETH under 1,650", NOW)  # type: ignore[arg-type]


def ob(block: int, executable: str, twap: str) -> Observation:
    return Observation(block, Decimal(executable), Decimal(twap))


def test_a_rule_holds_only_when_every_price_is_past_its_level_at_both_blocks() -> None:
    r = rule()
    assert holds(r, ob(100, "1640", "1645"), ob(900, "1641", "1648"))[0]
    for fin, head in [
        (ob(100, "1651", "1645"), ob(900, "1641", "1648")),  # the finalized block's executable price is above
        (ob(100, "1640", "1650"), ob(900, "1641", "1648")),  # the average sits at the level: not below it
        (ob(100, "1640", "1645"), ob(900, "1655", "1648")),  # the dip is over at the head
        (ob(100, "1640", "1645"), ob(900, "1641", "1660")),  # one swap pushed the head, the average disagrees
    ]:
        ok, why = holds(r, fin, head)
        assert not ok and "is not below 1650" in why
    assert holds(rule("sell", "above", "0.09"), ob(1, "0.091", "0.0905"), ob(2, "0.092", "0.0902"))[0]


def test_the_floor_keeps_the_fill_at_or_better_than_the_level() -> None:
    # 20 USDT (6 decimals) at no more than 1,650 each: at least 0.012121... WETH (18 decimals), rounded up
    f = floor(rule(), 20 * 10**6, 18, 6)
    assert f == 12_121_212_121_212_122
    assert Decimal(20) / (Decimal(f) / 10**18) <= Decimal(1650)
    # selling 1 WHSK (18 decimals) above 0.09 USDT: at least 0.09 USDT back
    assert floor(rule("sell", "above", "0.09"), 10**18, 18, 6) == 90_000


def test_a_rule_is_checked_when_made_and_named_by_its_content() -> None:
    with pytest.raises(ValueError):
        rule(level="0")
    with pytest.raises(ValueError):
        Rule("0xpool", "buy", "below", "1650", 1, NOW, "x", NOW)
    with pytest.raises(ValueError):
        Rule("0xpool", "hold", "below", "1650", 1, NOW + 1, "x", NOW)  # type: ignore[arg-type]
    assert rule().id == rule().id and rule().id != rule(level="1600").id
